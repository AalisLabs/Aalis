import { rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Harness, startHarness } from '../fixtures/works-harness.js';

// ════════════════════════════════════════════════════════════
// 发布审核的三个改动工具：site_prepare 把本机文件夹备成稿子，site_publish 把稿子发出去（新建与更新），site_unpublish 下线。
// 要不要人批由权限守卫按门槛判，工具只交一次判定（approveFor）：备稿交读文件夹的那一项，发布与下线交这件作品的（新建按备稿
// 的人；更新与下线按主人，主人是新建它时备稿的人，记在本机、版本对得上才算）。文件夹在范围内时每个要发的文件也要在范围内、
// 不用问，否则整个不备、不再交判定；只收静态网页的文件；判定放行才把读出的字节存进稿子；令牌不进结果与日志。
// ════════════════════════════════════════════════════════════

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
});
afterEach(() => h.stop());

const SITE = {
  'project/game/index.html': '<!doctype html><script src="app.js"></script>',
  'project/game/app.js': 'console.log(1)',
  'project/game/css/style.css': 'body{}',
  'project/game/img/logo.png': 'png',
};
const site = (files: Record<string, string> = SITE) => {
  for (const [path, content] of Object.entries(files)) h.write(path, content);
};
const GAME = { path: 'game', name: 'my-game' };
type Person = { platform: string; userId: string };
const prepare = (args: Record<string, unknown> = {}, people?: readonly Person[]) =>
  h.call('site_prepare', { ...GAME, ...args }, people);
/** 备好就发 */
const publish = (args: Record<string, unknown> = {}, people?: readonly Person[]) =>
  h.publish({ ...GAME, ...args }, people);
const posts = () => h.fake.requests.filter(r => r.method === 'POST');
/** 私有目录里稿子占的地方 */
const drafts = () => [...h.stored.keys()].filter(uri => uri.includes('/drafts/'));
/** 私有目录里的主人记录 */
const holdings = () => [...h.stored.keys()].filter(uri => uri.includes('/uploaders/'));
const A = { platform: 'onebot', userId: '30001' };
const B = { platform: 'onebot', userId: '30002' };
const OWNER = { platform: 'webui', userId: 'console' };
const IN_RANGE = { ok: true, inRange: true };
const versionOf = async () => (await h.site.management.get('my-game'))?.version;

describe('备稿', () => {
  it('交一次读文件夹的判定，放行了才读；交回稿子编号、文件数、字节数与是新建，不改线上', async () => {
    site();
    const bytes = Object.values(SITE).reduce((sum, content) => sum + content.length, 0);
    expect(await prepare()).toEqual({
      draft: expect.stringMatching(/^[0-9a-f]{12}$/),
      files: 4,
      bytes,
      mode: 'create',
    });
    expect(h.judged).toEqual([[IN_RANGE]]);
    expect(posts()).toEqual([]);
  });

  it('线上已有同名作品时写明更新哪个版本', async () => {
    site();
    await publish();
    expect(await prepare()).toMatchObject({ mode: 'update', version: await versionOf() });
  });

  it('判定不放行时不读、不留稿子，把原因交给模型', async () => {
    site();
    h.approveFor = () => ({ ok: false, reason: '<owner 拒绝了读这个文件夹>' });
    expect(await prepare()).toEqual({ error: '<owner 拒绝了读这个文件夹>' });
    expect(h.listed).toEqual([]);
    expect(drafts()).toEqual([]);
  });

  it('文件夹在范围内、里面有要问的文件时整个不备，写明是哪个，不再交判定', async () => {
    site();
    h.asked.add(join(h.project, 'game', 'app.js'));
    const { error } = await prepare();
    expect(error).toContain('app.js');
    expect(h.judged).toHaveLength(1);
    expect(drafts()).toEqual([]);
  });

  it('文件夹在范围外：判定带要问的项，放行了就整个读，不另核每个文件', async () => {
    h.write('outside/index.html', '<h1>x</h1>');
    const result = await prepare({ path: join(h.root, 'outside'), name: 'outside' });
    expect(result).toMatchObject({ files: 1 });
    expect(h.judged).toEqual([[{ ok: true, inRange: false, ask: expect.stringContaining('outside') }]]);
    expect(h.required).toHaveLength(1);
  });

  it('要人批时直接拒绝时触及判定直接拒，不读', async () => {
    h.write('outside/index.html', '<h1>x</h1>');
    h.boundary = 'deny';
    expect(await prepare({ path: join(h.root, 'outside') })).toEqual({ error: '越界的读直接拒绝' });
    expect(drafts()).toEqual([]);
  });

  it.each([25 * 1024 * 1024 + 1, 26 * 1024 * 1024])('文件列出后增至 %i 字节，按实读大小拒绝备稿', async size => {
    site({ 'project/game/index.html': 'x' });
    h.onRequire = paths => {
      if (paths.length === 1 && paths[0].endsWith('index.html'))
        h.write('project/game/index.html', new Uint8Array(size));
    };
    expect((await prepare()).error).toContain('实际合计超过 25.0 MB');
    expect(drafts()).toEqual([]);
  });

  it('回合中止时停下，不留稿子：查网址时与读文件夹时都是', async () => {
    site();
    h.fake.stall('/projects/works');
    const asking = prepare();
    await vi.waitFor(() => expect(h.fake.requests).toHaveLength(1));
    h.turn.abort();
    expect((await asking).error).toMatch(/abort/i);
    h.turn = new AbortController();
    h.approveFor = () => {
      h.turn.abort();
      return { ok: true };
    };
    expect((await prepare()).error).toMatch(/abort/i);
    expect(drafts()).toEqual([]);
  });
});

describe('发布', () => {
  it('发出去的是备稿时读到的字节：之后改文件夹、删文件都不影响；发成之后稿子删掉', async () => {
    site();
    const { draft } = await prepare();
    h.write('project/game/app.js', 'console.log(2)');
    h.write('project/game/extra.js', 'x');
    rmSync(join(h.project, 'game', 'css'), { recursive: true });
    expect(await h.call('site_publish', { name: 'my-game', draft })).toEqual({
      url: 'https://my-game.works.pages.dev',
      files: 4,
    });
    const files = h.fake.filesOf(h.fake.deployments[0]);
    expect([...files.keys()].sort()).toEqual(['/app.js', '/css/style.css', '/img/logo.png', '/index.html']);
    expect(files.get('/app.js')?.bytes.toString()).toBe('console.log(1)');
    expect(files.get('/css/style.css')?.contentType).toBe('text/css; charset=utf-8');
    expect(drafts()).toEqual([]);
    expect((await h.call('site_publish', { name: 'my-game', draft })).error).toContain(`没有稿子 ${draft}`);
    expect(h.fake.deployments).toHaveLength(1);
  });

  it('作品名与稿子的对不上时不交判定、不发：卡上列的是参数，批的人据作品名认', async () => {
    site();
    const { draft } = await prepare();
    h.judged.length = 0;
    expect(await h.call('site_publish', { draft, name: 'other-game' })).toEqual({
      error: `稿子 ${draft} 是作品 my-game 的，不是 other-game`,
    });
    expect(h.judged).toEqual([]);
    expect(posts()).toEqual([]);
  });

  it('判定不放行时不发，把原因交给模型；稿子还在，放行了照发', async () => {
    site();
    const { draft } = await prepare();
    h.approveFor = () => ({ ok: false, reason: '<owner 拒绝了这次发布>' });
    expect(await h.call('site_publish', { name: 'my-game', draft })).toEqual({ error: '<owner 拒绝了这次发布>' });
    expect(posts()).toEqual([]);
    h.approveFor = () => ({ ok: true });
    expect(await h.call('site_publish', { name: 'my-game', draft })).toMatchObject({ files: 4 });
  });

  it('备稿之后线上版本变了（新建了同名的、换了版本、下线了）就不发，交判定之前就拒，写明要重新备稿', async () => {
    site();
    const fresh = await prepare();
    const { management } = h.site;
    const index = [{ path: 'index.html', bytes: Buffer.from('y') }];
    const first = await management.publish('my-game', index, null);
    h.judged.length = 0;
    const stale = /my-game 的线上版本已变化，没有发布，请重新备稿/;
    expect((await h.call('site_publish', { name: 'my-game', draft: fresh.draft })).error).toMatch(stale);
    const update = await prepare();
    const second = await management.publish('my-game', index, first.version);
    h.judged.length = 0;
    expect((await h.call('site_publish', { name: 'my-game', draft: update.draft })).error).toMatch(stale);
    const last = await prepare();
    await management.unpublish('my-game', second.version);
    h.judged.length = 0;
    expect((await h.call('site_publish', { name: 'my-game', draft: last.draft })).error).toMatch(stale);
    expect(h.judged).toEqual([]);
    expect(h.fake.deployments).toEqual([]);
  });

  it('批的那段时间里线上版本变了，批下来也不发', async () => {
    site();
    const { draft } = await prepare();
    const send = vi.spyOn(h.site.management, 'publish');
    h.approveFor = () => {
      h.fake.addDeployment('my-game');
      return { ok: true };
    };
    expect((await h.call('site_publish', { name: 'my-game', draft })).error).toMatch(/线上版本已变化/);
    expect(send).not.toHaveBeenCalled();
  });

  it('备稿之后、判定期间目的地换了站点或不在了就不发，写明要重新备稿', async () => {
    site();
    const { draft } = await prepare();
    h.approveFor = () => {
      Object.assign(h.site.management, { identity: 'different-remote' });
      return { ok: true };
    };
    const moved = /备稿之后目的地已改变，没有发布，请重新备稿/;
    expect((await h.call('site_publish', { name: 'my-game', draft })).error).toMatch(moved);
    h.judged.length = 0;
    expect((await h.call('site_publish', { name: 'my-game', draft })).error).toMatch(moved);
    expect(h.judged).toEqual([]);
    expect(h.fake.deployments).toEqual([]);
  });

  it('稿子编号写错、带 ../、指到别处的都没有这份稿子，不读私有目录里别的东西', async () => {
    site();
    await publish();
    const [holding] = holdings();
    const { draft } = await prepare();
    // 别处放一份形状齐全的：编号写成到它的路径也认不到
    h.stored.set('pluginData:/publish-review/planted/draft.json', h.stored.get(drafts().at(-1) as string) as string);
    for (const id of [
      '',
      '0'.repeat(12),
      `${draft}/`,
      `x/../${draft}`,
      '../planted',
      '../drafts',
      `../../publish-review/drafts/${draft}`,
      holding.replace(/^.*publish-review/, '..'),
      String(draft).toUpperCase().padEnd(13, 'A'),
      `/${draft}`,
      `${draft}\0`,
    ])
      expect((await h.call('site_publish', { name: 'my-game', draft: id })).error, id).toContain('没有稿子');
    expect(posts().filter(r => r.path.endsWith('/deployments'))).toHaveLength(1);
  });

  it('同一份稿子同时发几次，只发出去一次，别的写明稿子已经没了', async () => {
    site();
    const { draft } = await prepare();
    const results = await Promise.all([1, 2, 3].map(() => h.call('site_publish', { name: 'my-game', draft })));
    expect(results.filter(result => result.url)).toHaveLength(1);
    expect(results.filter(result => String(result.error).includes('没有稿子'))).toHaveLength(2);
    expect(h.fake.deployments).toHaveLength(1);
  });

  it('放行之后回合中止，发到一半停下，稿子还在', async () => {
    site();
    const { draft } = await prepare();
    h.fake.stall('/upload-token');
    const sending = h.call('site_publish', { name: 'my-game', draft });
    await vi.waitFor(() => expect(h.fake.requests.some(r => r.path.endsWith('/upload-token'))).toBe(true));
    h.turn.abort();
    expect((await sending).error).toMatch(/abort/i);
    expect(h.fake.deployments).toEqual([]);
    h.turn = new AbortController();
    expect(await h.call('site_publish', { name: 'my-game', draft })).toMatchObject({ files: 4 });
  });
});

describe('作品的主人', () => {
  const holdersOf = (...holders: Person[]) => ({ ok: true, inRange: false, holders });
  const NOBODY = { ok: true, inRange: false };

  it('新建按备稿的那一轮的人判，谁来发都一样；他们就是主人，记在本机、不发到作品站；更新与下线按主人判', async () => {
    site();
    const { draft } = await prepare({}, [A, B]);
    await h.call('site_publish', { name: 'my-game', draft }, [OWNER]);
    expect(h.judged.at(-1)).toEqual([holdersOf(A, B)]);
    expect(holdings()).toHaveLength(1);
    expect(holdings()[0]).toMatch(/^pluginData:\/publish-review\//);
    expect(JSON.stringify(h.fake.requests)).not.toContain(A.userId);
    await publish({}, [A]);
    expect(h.judged.at(-1)).toEqual([holdersOf(A, B)]);
    await h.call('site_unpublish', { name: 'my-game' }, [B]);
    expect(h.judged.at(-1)).toEqual([holdersOf(A, B)]);
  });

  it('别人备的更新稿按作品的主人判，不按备稿的人；更新之后记录跟上新版本，主人不变', async () => {
    site();
    await publish({}, [A]);
    await publish({}, [B]);
    expect(h.judged.at(-1)).toEqual([holdersOf(A)]);
    await publish();
    expect(h.judged.at(-1)).toEqual([holdersOf(A)]);
  });

  it('作品在别处被改过（版本对不上记录）时没有主人：只认记录写下时的那一版', async () => {
    site();
    await publish({}, [A]);
    const management = h.site.management;
    await management.publish('my-game', [{ path: 'index.html', bytes: Buffer.from('y') }], (await versionOf()) ?? null);
    await publish({}, [A]);
    expect(h.judged.at(-1)).toEqual([NOBODY]);
  });

  it('本机的记录写坏了当作没有主人：读不出 JSON、人不是「平台:账号」、没有人、版本不是字符串都算', async () => {
    site();
    await publish({}, [A]);
    const [key] = holdings();
    const valid = (version?: string) => JSON.stringify({ people: ['onebot:30001'], version });
    for (const broken of [
      () => '{',
      (version?: string) => JSON.stringify({ people: ['onebot:30001', 'zz-no-colon'], version }),
      (version?: string) => JSON.stringify({ people: [], version }),
      () => JSON.stringify({ people: ['onebot:30001'], version: 1 }),
    ]) {
      // 每次按当前版本写：写对的记录这时算数（先核一遍），写坏的不算
      h.stored.set(key, valid(await versionOf()));
      await publish({}, [A]);
      expect(h.judged.at(-1)).toEqual([holdersOf(A)]);
      h.stored.set(key, broken(await versionOf()));
      await publish({}, [A]);
      expect(h.judged.at(-1), broken.toString()).toEqual([NOBODY]);
    }
  });

  it('没有人的一轮备的稿子新建出来没有主人', async () => {
    site();
    await publish({}, []);
    expect(h.judged.at(-1)).toEqual([NOBODY]);
    expect(holdings()).toEqual([]);
    expect(h.logs.filter(line => line.includes('主人没有记下'))).toEqual([]);
    await publish();
    expect(h.judged.at(-1)).toEqual([NOBODY]);
  });

  it('下线之后删掉本机的主人记录；删不掉时照样回已下线，记一条 warn', async () => {
    site();
    await publish();
    expect(holdings()).toHaveLength(1);
    expect(await h.call('site_unpublish', { name: 'my-game' })).toMatchObject({ removed: expect.any(String) });
    expect(holdings()).toEqual([]);
    await publish();
    h.stored.delete = () => {
      throw new Error('<盘只读>');
    };
    expect(await h.call('site_unpublish', { name: 'my-game' })).toMatchObject({ removed: expect.any(String) });
    expect(h.logs.filter(line => line.includes('<盘只读>'))).toHaveLength(1);
  });

  it('下线的判定不放行时不下线，把原因交给模型', async () => {
    site();
    await publish();
    h.approveFor = () => ({ ok: false, reason: '<不许>' });
    expect(await h.call('site_unpublish', { name: 'my-game' })).toEqual({ error: '<不许>' });
    expect(await h.call('site_get', { name: 'my-game' })).toMatchObject({ name: 'my-game' });
  });

  it('下线的判定期间同一提供方的远端身份改变即停下，不下线', async () => {
    site();
    await publish();
    h.approveFor = () => {
      Object.assign(h.site.management, { identity: 'different-remote' });
      return { ok: true };
    };
    expect((await h.call('site_unpublish', { name: 'my-game' })).error).toMatch(/目的地已改变/);
    expect(h.fake.deployments).toHaveLength(1);
  });

  it('真实站点链路：下线删光部署；删到一半失败时作品仍按原版本在线，再下线一次删完', async () => {
    site();
    expect(await publish()).toMatchObject({ files: 4 });
    const old = h.fake.deployments[0];
    h.fake.fail(`/deployments/${old.id}?force=true`, 503, 'temporary delete failure');
    expect(await publish()).toMatchObject({ files: 4 });
    const { version } = await h.call('site_get', { name: 'my-game' });
    h.fake.fail(`/deployments/${old.id}?force=true`, 503, 'temporary delete failure');
    const first = await h.call('site_unpublish', { name: 'my-game' });
    expect(first.error).toMatch(/temporary delete failure/);
    expect(await h.call('site_get', { name: 'my-game' })).toMatchObject({ version });
    expect(await h.call('site_unpublish', { name: 'my-game' })).toEqual({ removed: 'https://my-game.works.pages.dev' });
    expect(h.fake.deployments).toEqual([]);
    expect(await h.call('site_get', { name: 'my-game' })).toBeNull();
    expect(await h.call('site_list', {})).toEqual([]);
  });
});

describe('只收静态网页', () => {
  it('只收静态网页的文件：别的类型整个不备，写明是哪些、只收哪些', async () => {
    site({ ...SITE, 'project/game/notes.md': '# x', 'project/game/server/main.py': 'print(1)' });
    const { error } = await prepare();
    expect(error).toContain('notes.md：不是能发的类型（只收 html、htm、css、js、mjs、png');
    expect(error).toContain('server/main.py：不是能发的类型');
    expect(drafts()).toEqual([]);
  });

  it('Pages 的特殊文件名、带空格或汉字的路径不备；扩展名不分大小写', async () => {
    site({ ...SITE, 'project/game/_worker.js': 'x', 'project/game/my page.html': 'x', 'project/game/图/a.png': 'x' });
    const { error } = await prepare();
    expect(error).toContain('_worker.js：是 Cloudflare Pages 的特殊文件名');
    expect(error).toContain('my page.html：路径里只能有');
    expect(error).toContain('图/a.png：路径里只能有');

    h.write('project/upper/index.html', 'x');
    h.write('project/upper/LOGO.PNG', 'x');
    h.write('project/upper/js/_worker.js', 'x');
    expect(await publish({ path: 'upper' })).toMatchObject({ files: 3 });
    expect(h.fake.filesOf(h.fake.deployments[0]).get('/LOGO.PNG')?.contentType).toBe('image/png');
  });

  it('以点开头的文件与文件夹不备，也不读', async () => {
    site({ ...SITE, 'project/game/.env': 'TOKEN=x', 'project/game/.git/config': '[core]' });
    expect(await publish()).toMatchObject({ files: 4 });
    expect(h.required.flat().some(path => path.includes('/.'))).toBe(false);
    expect([...h.fake.filesOf(h.fake.deployments[0]).keys()].some(path => path.includes('/.'))).toBe(false);
  });

  it('符号链接不备：它可以指到文件夹之外', async () => {
    site();
    symlinkSync(h.write('private/notes.js', 'secret'), join(h.project, 'game', 'leak.js'));
    const { error } = await prepare();
    expect(error).toContain('leak.js：是符号链接');
  });

  it('根上没有 index.html 的不备', async () => {
    site({ 'project/game/page.html': '<h1>x</h1>' });
    expect((await prepare()).error).toContain('index.html');
  });

  it('文件多过上限的不备，数过上限就不再往下列', async () => {
    const many: Record<string, string> = { 'project/game/index.html': 'x', 'project/game/q/x.html': 'x' };
    for (let i = 0; i <= 200; i++) many[`project/game/p/${i}.html`] = 'x';
    site(many);
    expect((await prepare()).error).toContain('多于 200 个');
    expect(h.listed.some(dir => dir.endsWith('/game/q'))).toBe(false);
  });

  it('合计超过上限的不备', async () => {
    site({ 'project/game/index.html': 'x' });
    h.write('project/game/big.png', new Uint8Array(25 * 1024 * 1024));
    expect((await prepare()).error).toContain('超过 25.0 MB');
  });

  it('作品名不合写法的不交判定、不读', async () => {
    site();
    expect((await prepare({ name: 'My Game' })).error).toContain('作品名');
    expect(h.judged).toEqual([]);
  });

  it('目的地发不了的名字（与生产分支同名）不交判定、不读', async () => {
    site();
    expect((await prepare({ name: 'main' })).error).toMatch(/生产分支/);
    expect(h.judged).toEqual([]);
    expect(h.listed).toEqual([]);
  });

  it('Cloudflare 回错时把原因交给模型，令牌不进结果与日志', async () => {
    site();
    h.fake.fail('/deployments', 400, `project over quota (token ${h.fake.token})`);
    const result = await publish();
    expect(result.error).toMatch(/400.*project over quota/);
    const seen = JSON.stringify([result, h.logs]);
    expect(seen).not.toContain(h.fake.token);
  });
});
