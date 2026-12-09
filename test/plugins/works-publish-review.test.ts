import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Harness, OWNER, startHarness } from '../fixtures/works-harness.js';

// ════════════════════════════════════════════════════════════
// 发布审核的工具 site_publish：读她给的文件夹之前交触及判定；只收静态网页的文件；精确授权范围外的发布要 owner 批准，
// 卡上写要发的文件、大小与网址；批了才把读出的字节交给作品站，拒了、过期了不发；令牌不进结果、审批卡与日志。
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
const publish = (args: Record<string, unknown> = {}) =>
  h.publish({ path: 'game', name: 'my-game', reason: '群友要把小游戏发到网上', ...args });
const posts = () => h.fake.requests.filter(r => r.method === 'POST');

describe('发布审核', () => {
  it('明确授权只放行准确会话、目录、目的地、远端身份和作品名的新建', async () => {
    await h.stop();
    h = await startHarness({
      grants: (root, identity) => [
        {
          sessionId: 'webui:s1',
          platform: OWNER.platform,
          userId: OWNER.userId,
          path: join(root, 'project/game'),
          destinationId: '@aalis/plugin-works-site',
          identity,
          name: 'my-game',
        },
      ],
    });
    site();
    const result = await publish();
    expect(result).toMatchObject({ url: 'https://my-game.works.pages.dev', files: 4 });
    expect(h.cards).toHaveLength(0);
    site({ 'project/other/index.html': 'x' });
    await publish({ path: 'other', name: 'other' });
    expect(h.cards).toHaveLength(1);
  });

  it.each([
    'sessionId',
    'platform',
    'userId',
    'path',
    'destinationId',
    'identity',
    'name',
  ] as const)('限定授权的 %s 不匹配时仍须审批', async field => {
    await h.stop();
    h = await startHarness({
      grants: (root, identity) => [
        {
          sessionId: 'webui:s1',
          platform: OWNER.platform,
          userId: OWNER.userId,
          path: join(root, 'project/game'),
          destinationId: '@aalis/plugin-works-site',
          identity,
          name: 'my-game',
          [field]: field === 'path' ? join(root, 'project/other') : 'mismatch',
        },
      ],
    });
    site();
    expect(await publish()).toMatchObject({ files: 4 });
    expect(h.cards).toHaveLength(1);
  });

  it('授权未显式允许更新时，准确版本仍需 owner 审批', async () => {
    await h.stop();
    h = await startHarness({
      grants: (root, identity) => [
        {
          sessionId: 'webui:s1',
          platform: OWNER.platform,
          userId: OWNER.userId,
          path: join(root, 'project/game'),
          destinationId: '@aalis/plugin-works-site',
          identity,
          name: 'my-game',
        },
      ],
    });
    site();
    await publish();
    expect(h.cards).toHaveLength(0);
    const version = (await h.site.management?.get('my-game'))?.version;
    expect(await publish({ mode: 'update', expectedVersion: version })).toMatchObject({ files: 4 });
    expect(h.cards).toHaveLength(1);
  });

  it('只读查询也经过宿主配置策略', async () => {
    h.approveFor = () => ({ ok: false, reason: '宿主策略拒绝' });
    for (const name of ['site_destinations', 'site_list', 'site_get']) {
      expect((await h.call(name, { name: 'my-game' })).error).toBe('宿主策略拒绝');
    }
    expect(h.cards).toHaveLength(0);
  });

  it('判定拒绝的原因是文字对象时，报错写它的原文', async () => {
    h.approveFor = () => ({ ok: false, reason: { i18n: 'host', key: 'denied', source: '宿主策略拒绝' } });
    for (const name of ['site_destinations', 'site_list', 'site_get']) {
      expect((await h.call(name, { name: 'my-game' })).error).toBe('宿主策略拒绝');
    }
  });

  it('下线被判定拒绝、原因是文字对象时，报错写它的原文，不出卡', async () => {
    site();
    expect(await publish()).toMatchObject({ files: 4 });
    const cards = h.cards.length;
    h.approveFor = () => ({ ok: false, reason: { i18n: 'host', key: 'denied', source: '宿主策略拒绝' } });
    expect((await h.call('site_unpublish', { name: 'my-game', reason: '下线作品' })).error).toBe('宿主策略拒绝');
    expect(h.cards).toHaveLength(cards);
  });

  it('审批期间同一提供方的远端身份改变即停止发布', async () => {
    site();
    const management = h.site.management;
    if (!management) throw new Error('测试站点未提供管理能力');
    h.answer = () => {
      Object.assign(management, { identity: 'different-remote' });
      return { approvalId: 'a', approved: true };
    };
    expect((await publish()).error).toMatch(/目的地已变化/);
    expect(h.fake.deployments).toHaveLength(0);
  });

  it('真实站点链路：删除旧部署失败后可查询待清理并重试下线', async () => {
    site();
    expect(await publish()).toMatchObject({ files: 4 });
    const old = h.fake.deployments[0];
    h.fake.fail(`/deployments/${old.id}?force=true`, 503, 'temporary delete failure');
    const first = await h.call('site_unpublish', { name: 'my-game', reason: '下线作品' });
    expect(first.error).toMatch(/temporary delete failure/);
    const listed = await h.call('site_list', {});
    expect(JSON.stringify(listed)).toContain('cleanup-pending');
    const current = await h.call('site_get', { name: 'my-game' });
    expect(current).toMatchObject({ state: 'cleanup-pending', version: old.id });
    expect((await publish({ mode: 'update', expectedVersion: old.id })).error).toMatch(/重试下线/);
    const retried = await h.call('site_unpublish', { name: 'my-game', reason: '重试清理' });
    expect(retried).toMatchObject({ entry: 'replaced', remainingUrls: [] });
    expect(await h.call('site_get', { name: 'my-game' })).toBeNull();
    expect(await h.call('site_list', {})).toEqual([]);
  });

  it('待清理作品不能绕过清理发布，但可凭当前版本重试下线', async () => {
    site();
    await publish();
    const management = h.site.management;
    if (!management) throw new Error('测试站点未提供管理能力');
    const originalGet = management.get.bind(management);
    management.get = async (name, signal) => {
      const work = await originalGet(name, signal);
      return work ? { ...work, state: 'cleanup-pending' as const } : undefined;
    };
    expect(
      (await publish({ mode: 'update', expectedVersion: (await management.get('my-game'))?.version })).error,
    ).toMatch(/重试下线/);
    const result = await h.call('site_unpublish', { name: 'my-game', reason: '清理旧链接' });
    expect(result).toHaveProperty('entry');
    expect(h.cards.at(-1)?.tool).toBe('site_unpublish');
    expect(h.judged.at(-1)).toEqual([{ ok: true, inRange: false }]);
  });

  it('明确授权可以单独允许更新，仍须匹配当前版本', async () => {
    await h.stop();
    h = await startHarness({
      grants: (root, identity) => [
        {
          sessionId: 'webui:s1',
          platform: OWNER.platform,
          userId: OWNER.userId,
          path: join(root, 'project/game'),
          destinationId: '@aalis/plugin-works-site',
          identity,
          name: 'my-game',
          allowUpdate: true,
        },
      ],
    });
    site();
    expect(await publish()).toMatchObject({ files: 4 });
    const version = (await h.site.management?.get('my-game'))?.version;
    expect((await publish({ mode: 'update', expectedVersion: 'wrong' })).error).toMatch(/版本/);
    expect(await publish({ mode: 'update', expectedVersion: version })).toMatchObject({ files: 4 });
    expect(h.cards).toHaveLength(0);
  });

  it('文件在列出后变大时按实读字节拒绝', async () => {
    site({ 'project/game/index.html': 'x' });
    let changed = false;
    h.approveFor = judgments => {
      if (!changed && h.judged.length === 2 && judgments.length === 1) {
        changed = true;
        h.write('project/game/index.html', new Uint8Array(26 * 1024 * 1024));
      }
      return { ok: true };
    };
    expect((await publish()).error).toMatch(/实际合计超过/);
    expect(h.cards).toHaveLength(0);
  });

  it('非法发布模式在触及文件前拒绝', async () => {
    site();
    expect((await publish({ mode: 'overwrite' })).error).toMatch(/mode/);
    expect(h.judged).toEqual([]);
  });

  it('新建同名作品拒绝静默覆盖；更新必须提交准确版本', async () => {
    site();
    const first = await publish();
    expect(first).toMatchObject({ files: 4 });
    expect((await publish()).error).toMatch(/已存在/);
    expect((await publish({ mode: 'update', expectedVersion: 'wrong' })).error).toMatch(/版本/);
    const version = (await h.site.management?.get('my-game'))?.version;
    expect(version).toBeTruthy();
    const updated = await publish({ mode: 'update', expectedVersion: version });
    expect(updated).toMatchObject({ files: 4 });
  });

  it('批了才发：卡上写网址、每个文件与大小，只有 owner 能批；发出去的是读到的字节', async () => {
    site();
    const result = await publish();
    expect(result).toMatchObject({ url: 'https://my-game.works.pages.dev', files: 4 });

    expect(h.cards).toHaveLength(1);
    const [card] = h.cards;
    expect(card.args).toEqual({ path: 'game', name: 'my-game' });
    expect(card).toMatchObject({
      sessionId: 'webui:s1',
      turnId: 't1',
      callId: 'c1',
      people: [OWNER],
      tool: 'site_publish',
      approver: 'owner',
      reason: '群友要把小游戏发到网上',
    });
    expect(card.asks).toEqual([
      '目的地 @aalis/plugin-works-site',
      '新建作品：https://my-game.works.pages.dev',
      'css/style.css（6 B）',
      'img/logo.png（3 B）',
      'app.js（14 B）',
      'index.html（45 B）',
      '共 4 个文件，68 B',
    ]);
    expect(h.cardSignals).toEqual([h.turn.signal]);
    expect(card.canAnswer(OWNER)).toBe(true);
    expect(card.canAnswer({ platform: 'onebot', userId: '12345' })).toBe(false);

    const files = h.fake.filesOf(h.fake.deployments[0]);
    expect(files.get('/app.js')?.bytes.toString()).toBe('console.log(1)');
    expect(files.get('/css/style.css')?.contentType).toBe('text/css; charset=utf-8');
  });

  it('读之前交触及判定：范围内的照常读，越界的要问，问不准不读、不出发布的卡', async () => {
    site();
    await publish();
    expect(h.judged[0]).toEqual([{ ok: true, inRange: true }]);

    h.write('outside/index.html', '<h1>x</h1>');
    h.approveFor = judgments =>
      judgments.some(j => j.ok && j.ask) ? { ok: false, reason: 'owner 没批这次读' } : { ok: true };
    const result = await publish({ path: join(h.root, 'outside'), name: 'outside' });
    expect(result).toEqual({ error: 'owner 没批这次读' });
    expect(h.cards).toHaveLength(1);
    expect(h.fake.deployments).toHaveLength(1);
  });

  it('越界策略为拒时触及判定直接拒，不读、不出卡', async () => {
    h.write('outside/index.html', '<h1>x</h1>');
    h.boundary = 'deny';
    const result = await publish({ path: join(h.root, 'outside') });
    expect(result).toEqual({ error: '越界的读直接拒绝' });
    expect(h.cards).toEqual([]);
    expect(posts()).toEqual([]);
  });

  it('回合中止时停下：查网址时与发的时候都是', async () => {
    site();
    h.fake.stall('/projects/works');
    const asking = publish();
    await vi.waitFor(() => expect(h.fake.requests).toHaveLength(1));
    h.turn.abort();
    expect((await asking).error).toMatch(/abort/i);
  });

  it('批了之后回合中止，发到一半停下', async () => {
    site();
    h.fake.stall('/upload-token');
    const sending = publish();
    await vi.waitFor(() => expect(h.fake.requests.some(r => r.path.endsWith('/upload-token'))).toBe(true));
    h.turn.abort();
    expect((await sending).error).toMatch(/abort/i);
    expect(h.fake.deployments).toEqual([]);
  });

  it('拒了不发，把拒绝的原因交给模型', async () => {
    site();
    h.answer = () => ({ approvalId: 'a', approved: false, source: 'answer', message: 'owner 拒绝了这次发布' });
    expect(await publish()).toEqual({ error: 'owner 拒绝了这次发布' });
    expect(posts()).toEqual([]);
  });

  it('过期了不发', async () => {
    site();
    h.answer = () => ({ approvalId: 'a', approved: false, source: 'timeout', message: '等审批超时' });
    expect(await publish()).toEqual({ error: '等审批超时' });
    expect(posts()).toEqual([]);
  });

  it('只收静态网页的文件：别的类型整个拒掉，写明是哪些、只收哪些', async () => {
    site({ ...SITE, 'project/game/notes.md': '# x', 'project/game/server/main.py': 'print(1)' });
    const { error } = await publish();
    expect(error).toContain('notes.md：不是能发的类型（只收 html、htm、css、js、mjs、png');
    expect(error).toContain('server/main.py：不是能发的类型');
    expect(h.cards).toEqual([]);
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

  it('以点开头的文件与文件夹不发，也不上卡', async () => {
    site({ ...SITE, 'project/game/.env': 'TOKEN=x', 'project/game/.git/config': '[core]' });
    expect(await publish()).toMatchObject({ files: 4 });
    expect(h.cards[0].asks?.some(ask => ask.includes('.env') || ask.includes('.git'))).toBe(false);
    expect([...h.fake.filesOf(h.fake.deployments[0]).keys()].some(path => path.includes('/.'))).toBe(false);
  });

  it('符号链接不发：它可以指到文件夹之外', async () => {
    site();
    symlinkSync(h.write('private/notes.js', 'secret'), join(h.project, 'game', 'leak.js'));
    const { error } = await publish();
    expect(error).toContain('leak.js：是符号链接');
    expect(h.cards).toEqual([]);
  });

  it('根上没有 index.html 的不发', async () => {
    site({ 'project/game/page.html': '<h1>x</h1>' });
    expect((await publish()).error).toContain('index.html');
    expect(h.cards).toEqual([]);
  });

  it('文件多过上限的不发，数过上限就不再往下列', async () => {
    const many: Record<string, string> = { 'project/game/index.html': 'x', 'project/game/q/x.html': 'x' };
    for (let i = 0; i <= 200; i++) many[`project/game/p/${i}.html`] = 'x';
    site(many);
    expect((await publish()).error).toContain('多于 200 个');
    expect(h.listed.some(dir => dir.endsWith('/game/q'))).toBe(false);
    expect(h.cards).toEqual([]);
  });

  it('合计超过上限的不发', async () => {
    site({ 'project/game/index.html': 'x' });
    h.write('project/game/big.png', new Uint8Array(25 * 1024 * 1024));
    expect((await publish()).error).toContain('超过 25.0 MB');
    expect(h.cards).toEqual([]);
  });

  it('作品名不合写法的不读、不出卡', async () => {
    site();
    expect((await publish({ name: 'My Game' })).error).toContain('作品名');
    expect(h.judged).toEqual([]);
    expect(h.cards).toEqual([]);
  });

  it('Cloudflare 回错时把原因交给模型，令牌不进结果、审批卡与日志', async () => {
    site();
    h.fake.fail('/deployments', 400, `project over quota (token ${h.fake.token})`);
    const result = await publish();
    expect(result.error).toMatch(/400.*project over quota/);
    const seen = JSON.stringify([result, h.cards.map(({ canAnswer, ...card }) => card), h.logs]);
    expect(seen).not.toContain(h.fake.token);
  });
});
