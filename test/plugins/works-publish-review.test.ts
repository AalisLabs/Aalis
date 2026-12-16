import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Harness, startHarness } from '../fixtures/works-harness.js';

// ════════════════════════════════════════════════════════════
// 发布审核的三个改动工具：site_publish 新建、site_update 按版本更新、site_unpublish 下线。要不要人批由权限守卫按门槛判，
// 工具只交一次判定（approveFor）：读文件夹的那一项，更新与下线另加这件作品的判定（主人是新建它的那一轮的人，记在本机、
// 版本对得上才算）。文件夹在范围内时每个要发的文件也要在范围内、不用问，否则整个不发、不再交判定；只收静态网页的文件；
// 判定放行才把读出的字节交给作品站；令牌不进结果与日志。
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
const publish = (args: Record<string, unknown> = {}) => h.publish({ path: 'game', name: 'my-game', ...args });
const posts = () => h.fake.requests.filter(r => r.method === 'POST');
const A = { platform: 'onebot', userId: '30001' };
const B = { platform: 'onebot', userId: '30002' };
const IN_RANGE = { ok: true, inRange: true };
const versionOf = async () => (await h.site.management.get('my-game'))?.version;
const update = async (people?: readonly { platform: string; userId: string }[]) =>
  h.call('site_update', { path: 'game', name: 'my-game', expectedVersion: await versionOf() }, people);

describe('新建', () => {
  it('交一次读文件夹的判定，放行了才读；发出去的是读到的字节', async () => {
    site();
    const result = await publish();
    expect(result).toEqual({ url: 'https://my-game.works.pages.dev', files: 4 });
    expect(h.judged).toEqual([[IN_RANGE]]);
    const files = h.fake.filesOf(h.fake.deployments[0]);
    expect(files.get('/app.js')?.bytes.toString()).toBe('console.log(1)');
    expect(files.get('/css/style.css')?.contentType).toBe('text/css; charset=utf-8');
  });

  it('判定不放行时不读、不发，把原因交给模型', async () => {
    site();
    h.approveFor = () => ({ ok: false, reason: '<owner 拒绝了这次发布>' });
    expect(await publish()).toEqual({ error: '<owner 拒绝了这次发布>' });
    expect(h.listed).toEqual([]);
    expect(posts()).toEqual([]);
  });

  it('文件夹在范围内、里面有要问的文件时整个不发，写明是哪个，不再交判定', async () => {
    site();
    h.asked.add(join(h.project, 'game', 'app.js'));
    const { error } = await publish();
    expect(error).toContain('app.js');
    expect(h.judged).toHaveLength(1);
    expect(posts()).toEqual([]);
  });

  it('文件夹在范围外：判定带要问的项，放行了就整个读，不另核每个文件', async () => {
    h.write('outside/index.html', '<h1>x</h1>');
    const result = await publish({ path: join(h.root, 'outside'), name: 'outside' });
    expect(result).toMatchObject({ files: 1 });
    expect(h.judged).toEqual([[{ ok: true, inRange: false, ask: expect.stringContaining('outside') }]]);
    expect(h.required).toHaveLength(1);
  });

  it('要人批时直接拒绝时触及判定直接拒，不读', async () => {
    h.write('outside/index.html', '<h1>x</h1>');
    h.boundary = 'deny';
    expect(await publish({ path: join(h.root, 'outside') })).toEqual({ error: '越界的读直接拒绝' });
    expect(posts()).toEqual([]);
  });

  it('判定期间同一提供方的远端身份改变即停止发布', async () => {
    site();
    const management = h.site.management;
    h.approveFor = () => {
      Object.assign(management, { identity: 'different-remote' });
      return { ok: true };
    };
    expect((await publish()).error).toMatch(/目的地已变化/);
    expect(h.fake.deployments).toHaveLength(0);
  });

  it('同名作品已在时不新建，交判定之前就拒；更新另走 site_update，要准确的版本', async () => {
    site();
    expect(await publish()).toMatchObject({ files: 4 });
    expect((await publish()).error).toMatch(/已存在/);
    expect(h.judged).toHaveLength(1);
    const wrong = await h.call('site_update', { path: 'game', name: 'my-game', expectedVersion: 'wrong' });
    expect(wrong.error).toMatch(/版本/);
    expect(h.judged).toHaveLength(1);
    expect(await update()).toMatchObject({ files: 4 });
  });

  it.each([25 * 1024 * 1024 + 1, 26 * 1024 * 1024])('文件列出后增至 %i 字节，按实读大小拒绝发布', async size => {
    const send = vi.spyOn(h.site.management, 'publish');
    site({ 'project/game/index.html': 'x' });
    h.onRequire = paths => {
      if (paths.length === 1 && paths[0].endsWith('index.html'))
        h.write('project/game/index.html', new Uint8Array(size));
    };
    expect((await publish()).error).toContain('实际合计超过 25.0 MB');
    expect(send).not.toHaveBeenCalled();
  });

  it('回合中止时停下：查网址时与发的时候都是', async () => {
    site();
    h.fake.stall('/projects/works');
    const asking = publish();
    await vi.waitFor(() => expect(h.fake.requests).toHaveLength(1));
    h.turn.abort();
    expect((await asking).error).toMatch(/abort/i);
  });

  it('放行之后回合中止，发到一半停下', async () => {
    site();
    h.fake.stall('/upload-token');
    const sending = publish();
    await vi.waitFor(() => expect(h.fake.requests.some(r => r.path.endsWith('/upload-token'))).toBe(true));
    h.turn.abort();
    expect((await sending).error).toMatch(/abort/i);
    expect(h.fake.deployments).toEqual([]);
  });
});

describe('作品的主人', () => {
  it('新建它的那一轮的人都是主人，记在本机、不发到作品站；更新与下线交读的判定之外另交作品的判定', async () => {
    site();
    await h.call('site_publish', { path: 'game', name: 'my-game' }, [A, B]);
    const stored = [...h.stored.entries()];
    expect(stored).toHaveLength(1);
    expect(stored[0][0]).toMatch(/^pluginData:\/publish-review\//);
    expect(JSON.stringify(h.fake.requests)).not.toContain(A.userId);
    await update([A]);
    expect(h.judged.at(-1)).toEqual([IN_RANGE, { ok: true, inRange: false, holders: [A, B] }]);
    await h.call('site_unpublish', { name: 'my-game' }, [B]);
    expect(h.judged.at(-1)).toEqual([{ ok: true, inRange: false, holders: [A, B] }]);
  });

  it('经 site_update 更新之后记录跟上新版本，主人不变', async () => {
    site();
    await h.call('site_publish', { path: 'game', name: 'my-game' }, [A]);
    await update([A]);
    await update();
    expect(h.judged.at(-1)).toEqual([IN_RANGE, { ok: true, inRange: false, holders: [A] }]);
  });

  it('作品在别处被改过（版本对不上记录）时没有主人：只认记录写下时的那一版', async () => {
    site();
    await h.call('site_publish', { path: 'game', name: 'my-game' }, [A]);
    const management = h.site.management;
    await management.publish('my-game', [{ path: 'index.html', bytes: Buffer.from('y') }], (await versionOf()) ?? null);
    await update([A]);
    expect(h.judged.at(-1)).toEqual([IN_RANGE, { ok: true, inRange: false }]);
  });

  it('本机的记录写坏了当作没有主人：读不出 JSON、人不是「平台:账号」、没有人、版本不是字符串都算', async () => {
    site();
    await h.call('site_publish', { path: 'game', name: 'my-game' }, [A]);
    const [key] = h.stored.keys();
    const valid = (version?: string) => JSON.stringify({ people: ['onebot:30001'], version });
    for (const broken of [
      () => '{',
      (version?: string) => JSON.stringify({ people: ['onebot:30001', 'zz-no-colon'], version }),
      (version?: string) => JSON.stringify({ people: [], version }),
      () => JSON.stringify({ people: ['onebot:30001'], version: 1 }),
    ]) {
      // 每次按当前版本写：写对的记录这时算数（先核一遍），写坏的不算
      h.stored.set(key, valid(await versionOf()));
      await update([A]);
      expect(h.judged.at(-1)).toEqual([IN_RANGE, { ok: true, inRange: false, holders: [A] }]);
      h.stored.set(key, broken(await versionOf()));
      await update([A]);
      expect(h.judged.at(-1), broken.toString()).toEqual([IN_RANGE, { ok: true, inRange: false }]);
    }
  });

  it('没有人的一轮新建的没有主人', async () => {
    site();
    await h.call('site_publish', { path: 'game', name: 'my-game' }, []);
    expect(h.stored.size).toBe(0);
    expect(h.logs.filter(line => line.includes('主人没有记下'))).toEqual([]);
    await update();
    expect(h.judged.at(-1)).toEqual([IN_RANGE, { ok: true, inRange: false }]);
  });

  it('下线之后删掉本机的主人记录；删不掉时照样回已下线，记一条 warn', async () => {
    site();
    await publish();
    expect(h.stored.size).toBe(1);
    expect(await h.call('site_unpublish', { name: 'my-game' })).toMatchObject({ removed: expect.any(String) });
    expect(h.stored.size).toBe(0);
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
    expect((await h.call('site_unpublish', { name: 'my-game' })).error).toMatch(/目的地已变化/);
    expect(h.fake.deployments).toHaveLength(1);
  });

  it('真实站点链路：下线删光部署；删到一半失败时作品仍按原版本在线，再下线一次删完', async () => {
    site();
    expect(await publish()).toMatchObject({ files: 4 });
    const old = h.fake.deployments[0];
    h.fake.fail(`/deployments/${old.id}?force=true`, 503, 'temporary delete failure');
    expect(await update()).toMatchObject({ files: 4 });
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

describe('只发静态网页', () => {
  it('只收静态网页的文件：别的类型整个拒掉，写明是哪些、只收哪些', async () => {
    site({ ...SITE, 'project/game/notes.md': '# x', 'project/game/server/main.py': 'print(1)' });
    const { error } = await publish();
    expect(error).toContain('notes.md：不是能发的类型（只收 html、htm、css、js、mjs、png');
    expect(error).toContain('server/main.py：不是能发的类型');
    expect(posts()).toEqual([]);
  });

  it('Pages 的特殊文件名、带空格或汉字的路径不发；扩展名不分大小写', async () => {
    site({ ...SITE, 'project/game/_worker.js': 'x', 'project/game/my page.html': 'x', 'project/game/图/a.png': 'x' });
    const { error } = await publish();
    expect(error).toContain('_worker.js：是 Cloudflare Pages 的特殊文件名');
    expect(error).toContain('my page.html：路径里只能有');
    expect(error).toContain('图/a.png：路径里只能有');

    h.write('project/upper/index.html', 'x');
    h.write('project/upper/LOGO.PNG', 'x');
    h.write('project/upper/js/_worker.js', 'x');
    expect(await publish({ path: 'upper' })).toMatchObject({ files: 3 });
    expect(h.fake.filesOf(h.fake.deployments[0]).get('/LOGO.PNG')?.contentType).toBe('image/png');
  });

  it('以点开头的文件与文件夹不发，也不读', async () => {
    site({ ...SITE, 'project/game/.env': 'TOKEN=x', 'project/game/.git/config': '[core]' });
    expect(await publish()).toMatchObject({ files: 4 });
    expect(h.required.flat().some(path => path.includes('/.'))).toBe(false);
    expect([...h.fake.filesOf(h.fake.deployments[0]).keys()].some(path => path.includes('/.'))).toBe(false);
  });

  it('符号链接不发：它可以指到文件夹之外', async () => {
    site();
    symlinkSync(h.write('private/notes.js', 'secret'), join(h.project, 'game', 'leak.js'));
    const { error } = await publish();
    expect(error).toContain('leak.js：是符号链接');
  });

  it('根上没有 index.html 的不发', async () => {
    site({ 'project/game/page.html': '<h1>x</h1>' });
    expect((await publish()).error).toContain('index.html');
  });

  it('文件多过上限的不发，数过上限就不再往下列', async () => {
    const many: Record<string, string> = { 'project/game/index.html': 'x', 'project/game/q/x.html': 'x' };
    for (let i = 0; i <= 200; i++) many[`project/game/p/${i}.html`] = 'x';
    site(many);
    expect((await publish()).error).toContain('多于 200 个');
    expect(h.listed.some(dir => dir.endsWith('/game/q'))).toBe(false);
  });

  it('合计超过上限的不发', async () => {
    site({ 'project/game/index.html': 'x' });
    h.write('project/game/big.png', new Uint8Array(25 * 1024 * 1024));
    expect((await publish()).error).toContain('超过 25.0 MB');
  });

  it('作品名不合写法的不交判定、不读', async () => {
    site();
    expect((await publish({ name: 'My Game' })).error).toContain('作品名');
    expect(h.judged).toEqual([]);
  });

  it('目的地发不了的名字（与生产分支同名）不交判定、不读', async () => {
    site();
    expect((await publish({ name: 'main' })).error).toMatch(/生产分支/);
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
