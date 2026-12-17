import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveDepRanges, writeProject } from '../../packages/create-aalis/src/cli.js';

// create-aalis 写进生成项目的版本：没给 --channel 时只取 latest 标签指的那一版。给了时另查成熟度不低于所给档的标签，在 latest
// 指的那一版与这些标签上成熟度不低于所给档（alpha < beta < rc < 正式版，预发布号的第一段认不出的不收）的版本里取 semver 最高的。
// 都取不到时回退 latest，由 npm install 时再定。

afterEach(() => {
  vi.unstubAllGlobals();
});

/** 替身源：按 {包名: {标签: 版本}} 回 /<包名>/<标签>，没写的标签回 404（与源上没有这个标签时一样）；asked 记下问过的路径 */
function serve(tags: Record<string, Record<string, string>>): { url: string; asked: string[] } {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const path = decodeURIComponent(new URL(url).pathname);
    asked.push(path);
    const at = path.lastIndexOf('/');
    const version = tags[path.slice(1, at)]?.[path.slice(at + 1)];
    return version === undefined
      ? Response.json({ error: 'version not found' }, { status: 404 })
      : Response.json({ version });
  });
  return { url: 'https://registry.example', asked };
}

const PKG = '@aalis/plugin-demo';
const askedTags = (asked: string[]) => asked.map(path => path.slice(PKG.length + 2)).sort();

describe('没给渠道', () => {
  it('只问 latest 标签：有更新的 beta 也不看', async () => {
    const source = serve({ [PKG]: { latest: '0.23.3', beta: '0.24.0-beta.2' } });
    expect((await resolveDepRanges(source.url, [PKG])).get(PKG)).toBe('^0.23.3');
    expect(source.asked).toEqual([`/${PKG}/latest`]);
  });

  it.each([
    ['latest 指着 rc 版', '0.24.0-rc.1'],
    ['latest 指着 alpha 版', '0.25.0-alpha.1'],
  ])('%s时取它', async (_name, latest) => {
    const source = serve({ [PKG]: { latest, rc: '0.26.0-rc.1' } });
    expect((await resolveDepRanges(source.url, [PKG])).get(PKG)).toBe(`^${latest}`);
  });

  it.each([
    ['只有 beta 标签', { beta: '0.1.0-beta.1' }],
    ['两个标签都没有', {}],
  ])('取不到 latest（%s）：回退 latest', async (_name, tags) => {
    const source = serve({ [PKG]: tags });
    expect((await resolveDepRanges(source.url, [PKG])).get(PKG)).toBe('latest');
  });
});

describe('--channel beta', () => {
  it('查 latest、beta 与 rc 三个标签', async () => {
    const source = serve({ [PKG]: { latest: '0.23.3', alpha: '0.25.0-alpha.1' } });
    expect((await resolveDepRanges(source.url, [PKG], 'beta')).get(PKG)).toBe('^0.23.3');
    expect(askedTags(source.asked)).toEqual(['beta', 'latest', 'rc']);
  });

  it.each([
    ['rc 比 beta 新：取 rc', { latest: '0.23.3', beta: '0.24.0-beta.3', rc: '0.24.0-rc.1' }, '^0.24.0-rc.1'],
    ['beta 比 latest 新：取 beta', { latest: '0.23.3', beta: '0.24.0-beta.2' }, '^0.24.0-beta.2'],
    ['beta 比 latest 旧：取 latest', { latest: '0.24.1', beta: '0.24.0-beta.5' }, '^0.24.1'],
    ['没有 beta 标签：取 latest', { latest: '0.5.0' }, '^0.5.0'],
    ['只取得到 beta：取 beta', { beta: '0.1.0-beta.1' }, '^0.1.0-beta.1'],
    [
      'latest 指着 alpha 版：渠道只往上加，比渠道收的新就取它',
      { latest: '0.25.0-alpha.1', beta: '0.24.0-beta.2' },
      '^0.25.0-alpha.1',
    ],
    ['预发布号的第一段认不出：不取它', { latest: '0.24.0', beta: '0.25.0-next.1' }, '^0.24.0'],
    ['预发布号的第一段只是以 beta 开头：不取它', { latest: '0.24.0', beta: '0.25.0-beta-canary.1' }, '^0.24.0'],
    ['预发布号的第一段不分大小写', { latest: '0.24.0', beta: '0.25.0-BETA.1' }, '^0.25.0-BETA.1'],
    ['带前缀 v 的版本号认不出，当作没取到', { latest: '0.24.0', beta: 'v0.25.0' }, '^0.24.0'],
    ['带构建号的版本号认不出，当作没取到', { latest: '0.24.0', beta: '0.25.0+build.1' }, '^0.24.0'],
    ['标签上取到的都不够成熟、也没有 latest：回退 latest', { beta: '0.25.0-alpha.1' }, 'latest'],
    ['三个标签都取不到：回退 latest', {}, 'latest'],
  ])('%s', async (_name, tags, range) => {
    const source = serve({ [PKG]: tags });
    expect((await resolveDepRanges(source.url, [PKG], 'beta')).get(PKG)).toBe(range);
  });

  it.each([
    ['同一版本的正式版比它的预发布版新', '0.24.0-beta.2', '0.24.0'],
    ['次版本按数字比', '0.9.0', '0.10.0-beta.1'],
    ['修订号按数字比', '0.24.9', '0.24.10-beta.1'],
    ['预发布号的数字段按数字比', '0.24.0-beta.9', '0.24.0-beta.10'],
    ['预发布号的字母段按字符比', '0.24.0-beta.3', '0.24.0-rc.1'],
    ['预发布号前面的段都相同时段多的在后', '0.24.0-beta', '0.24.0-beta.1'],
  ])('按 semver 比：%s（%s 低于 %s），不论哪个在哪个标签上', async (_name, lower, higher) => {
    for (const tags of [
      { latest: lower, beta: higher },
      { latest: higher, beta: lower },
    ]) {
      const source = serve({ [PKG]: tags });
      expect((await resolveDepRanges(source.url, [PKG], 'beta')).get(PKG), JSON.stringify(tags)).toBe(`^${higher}`);
    }
  });
});

describe('--channel rc', () => {
  it('只查 latest 与 rc：有更新的 beta 也不看', async () => {
    const source = serve({ [PKG]: { latest: '0.23.3', beta: '0.24.0-beta.2' } });
    expect((await resolveDepRanges(source.url, [PKG], 'rc')).get(PKG)).toBe('^0.23.3');
    expect(askedTags(source.asked)).toEqual(['latest', 'rc']);
  });

  it.each([
    ['rc 比 latest 新：取 rc', { latest: '0.23.3', rc: '0.24.0-rc.1' }, '^0.24.0-rc.1'],
    ['只有 beta 标签：回退 latest', { beta: '0.24.0-beta.2' }, 'latest'],
    ['latest 指着 beta 版：照样算进去，取最高的', { latest: '0.24.0-beta.3', rc: '0.23.0-rc.2' }, '^0.24.0-beta.3'],
  ])('%s', async (_name, tags, range) => {
    const source = serve({ [PKG]: tags });
    expect((await resolveDepRanges(source.url, [PKG], 'rc')).get(PKG)).toBe(range);
  });
});

it('--channel alpha 查 latest、alpha、beta 与 rc 四个标签，取成熟度不低于 alpha 的里最高的', async () => {
  const tags = { latest: '0.23.3', alpha: '0.25.0-alpha.1', beta: '0.24.0-beta.2', rc: '0.24.0-rc.1' };
  const source = serve({ [PKG]: tags });
  expect((await resolveDepRanges(source.url, [PKG], 'alpha')).get(PKG)).toBe('^0.25.0-alpha.1');
  expect(askedTags(source.asked)).toEqual(['alpha', 'beta', 'latest', 'rc']);
});

it('生成的项目按所给渠道写版本', async () => {
  const tags = { latest: '0.23.3', beta: '0.24.0-beta.2' };
  const source = serve({ '@aalis/core': tags, '@aalis/runtime': tags });
  const dir = await mkdtemp(join(tmpdir(), 'aalis-channel-'));
  try {
    await writeProject(
      { projectName: 'my-bot', plan: { tier: 'bare' }, enabled: new Set(), probe: null, ui: 'zh-CN' },
      { dir, registry: source.url, channel: 'beta' },
    );
    const { dependencies } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf-8'));
    expect(dependencies).toEqual({ '@aalis/core': '^0.24.0-beta.2', '@aalis/runtime': '^0.24.0-beta.2' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
