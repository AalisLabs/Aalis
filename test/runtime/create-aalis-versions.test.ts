import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveDepRanges, writeProject } from '../../packages/create-aalis/src/cli.js';

// create-aalis 写进生成项目的版本：装和它自己同一渠道的包。它自己是正式版时只取 latest 标签；它自己带预发布部分时取 beta 与
// latest 两个标签里按 semver 更高的那个。都取不到时回退 latest，由 npm install 时再定。

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

/** 假源：按 {包名: {标签: 版本}} 回 /<包名>/<标签>，没写的标签回 404（与源上没有这个标签时一样）；asked 记下问过的路径 */
async function serve(tags: Record<string, Record<string, string>>): Promise<{ url: string; asked: string[] }> {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    const path = decodeURIComponent(request.url ?? '');
    asked.push(path);
    const at = path.lastIndexOf('/');
    const version = tags[path.slice(1, at)]?.[path.slice(at + 1)];
    response.setHeader('content-type', 'application/json');
    response.statusCode = version === undefined ? 404 : 200;
    response.end(JSON.stringify(version === undefined ? { error: 'version not found' } : { version }));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('未监听 TCP');
  return { url: `http://127.0.0.1:${address.port}`, asked };
}

const PKG = '@aalis/plugin-demo';

describe('create-aalis 是预发布版', () => {
  const self = '0.12.0-beta.1';

  it.each([
    ['beta 比 latest 新：取 beta', { latest: '0.23.3', beta: '0.24.0-beta.2' }, '^0.24.0-beta.2'],
    ['beta 比 latest 旧：取 latest', { latest: '0.24.1', beta: '0.24.0-beta.5' }, '^0.24.1'],
    ['没有 beta 标签：取 latest', { latest: '0.5.0' }, '^0.5.0'],
    ['只取得到 beta：取 beta', { beta: '0.1.0-beta.1' }, '^0.1.0-beta.1'],
    ['带前缀 v 的版本号认不出，当作没取到', { latest: '0.24.0', beta: 'v0.25.0' }, '^0.24.0'],
    ['带构建号的版本号认不出，当作没取到', { latest: '0.24.0', beta: '0.25.0+build.1' }, '^0.24.0'],
    ['两个标签都取不到：回退 latest', {}, 'latest'],
  ])('%s', async (_name, tags, range) => {
    const source = await serve({ [PKG]: tags });
    expect((await resolveDepRanges(source.url, [PKG], self)).get(PKG)).toBe(range);
  });

  it.each([
    ['同一版本的正式版比它的预发布版新', '0.24.0-beta.2', '0.24.0'],
    ['次版本按数字比', '0.9.0', '0.10.0-beta.1'],
    ['修订号按数字比', '0.24.9', '0.24.10-beta.1'],
    ['预发布号的数字段按数字比', '0.24.0-beta.9', '0.24.0-beta.10'],
    ['预发布号的字母段按字符比', '0.24.0-beta.3', '0.24.0-rc.1'],
    ['预发布号的数字段在字母段前', '0.24.0-1', '0.24.0-beta'],
    ['预发布号前面的段都相同时段多的在后', '0.24.0-beta', '0.24.0-beta.1'],
  ])('按 semver 比：%s（%s 低于 %s），不论哪个在哪个标签上', async (_name, lower, higher) => {
    for (const tags of [
      { latest: lower, beta: higher },
      { latest: higher, beta: lower },
    ]) {
      const source = await serve({ [PKG]: tags });
      expect((await resolveDepRanges(source.url, [PKG], self)).get(PKG), JSON.stringify(tags)).toBe(`^${higher}`);
    }
  });
});

describe('create-aalis 是正式版', () => {
  const self = '0.12.0';

  it('只问 latest 标签：有更新的 beta 也不看', async () => {
    const source = await serve({ [PKG]: { latest: '0.23.3', beta: '0.24.0-beta.2' } });
    expect((await resolveDepRanges(source.url, [PKG], self)).get(PKG)).toBe('^0.23.3');
    expect(source.asked).toEqual([`/${PKG}/latest`]);
  });

  it.each([
    ['只有 beta 标签', { beta: '0.1.0-beta.1' }],
    ['两个标签都没有', {}],
  ])('取不到 latest（%s）：回退 latest', async (_name, tags) => {
    const source = await serve({ [PKG]: tags });
    expect((await resolveDepRanges(source.url, [PKG], self)).get(PKG)).toBe('latest');
  });
});

it('渠道按 create-aalis 自己 package.json 里的版本号定', async () => {
  const manifest = new URL('../../packages/create-aalis/package.json', import.meta.url);
  const { version } = JSON.parse(await readFile(manifest, 'utf-8')) as { version: string };
  const tags = { latest: '0.23.3', beta: '0.24.0-beta.2' };
  const source = await serve({ '@aalis/core': tags, '@aalis/runtime': tags });
  const dir = await mkdtemp(join(tmpdir(), 'aalis-channel-'));
  try {
    await writeProject(
      { projectName: 'my-bot', plan: { tier: 'bare' }, enabled: new Set(), probe: null, ui: 'zh-CN' },
      { dir, registry: source.url },
    );
    const { dependencies } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf-8'));
    const range = /^\d+\.\d+\.\d+-/.test(version) ? '^0.24.0-beta.2' : '^0.23.3';
    expect(dependencies).toEqual({ '@aalis/core': range, '@aalis/runtime': range });
    expect(existsSync(join(dir, 'cli.mjs')), '没有 WebUI 服务的项目不生成终端入口').toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
