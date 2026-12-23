import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveDepRanges, writeProject } from '../../packages/create-aalis/src/cli.js';
import template from '../../packages/template/src/index.js';

// create-aalis 写进生成项目的版本：没给 --channel 时只取 latest 标签指的那一版。给了时另查成熟度不低于所给档的标签，在 latest
// 与这些标签指的版本里只取成熟度不低于所给档（alpha < beta < rc < 正式版，预发布号的第一段认不出的不收）的，取 semver 最高的。
// 源上没有的标签算没取到；有一个标签查询本身失败（连不上、别的错误码、回的内容不合格式）时这个包不按查到的部分选。都取不到或查询
// 失败时回退 latest，由 npm install 时再定。取到的是正式版时写 ^<版本>，是预发布版时写确切的版本号：caret 在同一主次修订号上还收
// 预发布号按 ASCII 序不低于它的别的预发布版，npm install 会装上没选中的那一版。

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
  ])('%s时取它，写确切的版本号', async (_name, latest) => {
    const source = serve({ [PKG]: { latest, rc: '0.26.0-rc.1' } });
    expect((await resolveDepRanges(source.url, [PKG])).get(PKG)).toBe(latest);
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
    ['rc 比 beta 新：取 rc', { latest: '0.23.3', beta: '0.24.0-beta.3', rc: '0.24.0-rc.1' }, '0.24.0-rc.1'],
    ['beta 比 latest 新：取 beta', { latest: '0.23.3', beta: '0.24.0-beta.2' }, '0.24.0-beta.2'],
    ['beta 比 latest 旧：取 latest', { latest: '0.24.1', beta: '0.24.0-beta.5' }, '^0.24.1'],
    ['没有 beta 标签：取 latest', { latest: '0.5.0' }, '^0.5.0'],
    ['只取得到 beta：取 beta', { beta: '0.1.0-beta.1' }, '0.1.0-beta.1'],
    [
      'latest 指着更新的 alpha 版：不取它，取 beta',
      { latest: '0.25.0-alpha.1', beta: '0.24.0-beta.2' },
      '0.24.0-beta.2',
    ],
    [
      'latest 指着预发布号认不出的版本：不取它，取 beta',
      { latest: '0.25.0-next.1', beta: '0.24.0-beta.2' },
      '0.24.0-beta.2',
    ],
    ['预发布号的第一段认不出：不取它', { latest: '0.24.0', beta: '0.25.0-next.1' }, '^0.24.0'],
    ['预发布号的第一段只是以 beta 开头：不取它', { latest: '0.24.0', beta: '0.25.0-beta-canary.1' }, '^0.24.0'],
    ['预发布号的第一段不分大小写', { latest: '0.24.0', beta: '0.25.0-BETA.1' }, '0.25.0-BETA.1'],
    [
      '标签上的版本号带前缀 v：回的内容不合格式，查询算失败，回退 latest',
      { latest: '0.24.0', beta: 'v0.25.0' },
      'latest',
    ],
    [
      '标签上的版本号带构建号：回的内容不合格式，查询算失败，回退 latest',
      { latest: '0.24.0', beta: '0.25.0+build.1' },
      'latest',
    ],
    ['标签上取到的都不够成熟、也没有 latest：回退 latest', { beta: '0.25.0-alpha.1' }, 'latest'],
    ['三个标签都取不到：回退 latest', {}, 'latest'],
  ])('%s', async (_name, tags, range) => {
    const source = serve({ [PKG]: tags });
    expect((await resolveDepRanges(source.url, [PKG], 'beta')).get(PKG)).toBe(range);
  });

  it.each([
    ['同一版本的正式版比它的预发布版新', '0.24.0-beta.2', '0.24.0', '^0.24.0'],
    ['次版本按数字比', '0.9.0', '0.10.0-beta.1', '0.10.0-beta.1'],
    ['修订号按数字比', '0.24.9', '0.24.10-beta.1', '0.24.10-beta.1'],
    ['预发布号的数字段按数字比', '0.24.0-beta.9', '0.24.0-beta.10', '0.24.0-beta.10'],
    ['预发布号的字母段按字符比', '0.24.0-beta.3', '0.24.0-rc.1', '0.24.0-rc.1'],
    ['预发布号前面的段都相同时段多的在后', '0.24.0-beta', '0.24.0-beta.1', '0.24.0-beta.1'],
  ])('按 semver 比：%s（%s 低于 %s），不论哪个在哪个标签上', async (_name, lower, higher, range) => {
    for (const tags of [
      { latest: lower, beta: higher },
      { latest: higher, beta: lower },
    ]) {
      const source = serve({ [PKG]: tags });
      expect((await resolveDepRanges(source.url, [PKG], 'beta')).get(PKG), JSON.stringify(tags)).toBe(range);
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
    ['rc 比 latest 新：取 rc', { latest: '0.23.3', rc: '0.24.0-rc.1' }, '0.24.0-rc.1'],
    ['rc 标签上是大写的 RC：取它', { latest: '0.23.3', rc: '0.24.0-RC.1' }, '0.24.0-RC.1'],
    ['只有 beta 标签：回退 latest', { beta: '0.24.0-beta.2' }, 'latest'],
    ['latest 指着更新的 beta 版：不取它，取 rc', { latest: '0.24.0-beta.3', rc: '0.23.0-rc.2' }, '0.23.0-rc.2'],
    ['latest 指着 beta 版、没有 rc 标签：都取不到，回退 latest', { latest: '0.24.0-beta.3' }, 'latest'],
  ])('%s', async (_name, tags, range) => {
    const source = serve({ [PKG]: tags });
    expect((await resolveDepRanges(source.url, [PKG], 'rc')).get(PKG)).toBe(range);
  });
});

describe('查询失败', () => {
  const failures: Array<[string, () => Promise<Response>]> = [
    [
      '连不上',
      async () => {
        throw new TypeError('fetch failed');
      },
    ],
    ['回 503', async () => new Response('busy', { status: 503 })],
    ['回的不是 JSON', async () => new Response('<html></html>')],
    ['回的版本号不是字符串', async () => Response.json({ version: 25 })],
  ];

  it.each(failures)('--channel rc，latest 的查询%s、rc 标签在：不按查到的 rc 选，回退 latest', async (_name, fail) => {
    vi.stubGlobal('fetch', async (url: string) =>
      url.endsWith('/latest') ? fail() : Response.json({ version: '0.24.0-rc.3' }),
    );
    expect((await resolveDepRanges('https://registry.example', [PKG], 'rc')).get(PKG)).toBe('latest');
  });

  it.each(failures)('--channel rc，rc 标签的查询%s：不按查到的 latest 选，回退 latest', async (_name, fail) => {
    vi.stubGlobal('fetch', async (url: string) =>
      url.endsWith('/rc') ? fail() : Response.json({ version: '0.25.0' }),
    );
    expect((await resolveDepRanges('https://registry.example', [PKG], 'rc')).get(PKG)).toBe('latest');
  });

  it('--channel rc，源上没有 rc 标签（回 404）：不算查询失败，照常取 latest 指的那一版', async () => {
    const source = serve({ [PKG]: { latest: '0.25.0' } });
    expect((await resolveDepRanges(source.url, [PKG], 'rc')).get(PKG)).toBe('^0.25.0');
    expect(askedTags(source.asked)).toEqual(['latest', 'rc']);
  });

  it('一个包查询失败只让它回退 latest，别的包照常选', async () => {
    const other = '@aalis/plugin-other';
    vi.stubGlobal('fetch', async (url: string) =>
      url.includes(other) ? Response.json({ version: '0.25.0-rc.1' }) : new Response('busy', { status: 503 }),
    );
    const ranges = await resolveDepRanges('https://registry.example', [PKG, other], 'rc');
    expect(Object.fromEntries(ranges)).toEqual({ [PKG]: 'latest', [other]: '0.25.0-rc.1' });
  });
});

it('--channel alpha 查 latest、alpha、beta 与 rc 四个标签，取成熟度不低于 alpha 的里最高的', async () => {
  const tags = { latest: '0.23.3', alpha: '0.25.0-alpha.1', beta: '0.24.0-beta.2', rc: '0.24.0-rc.1' };
  const source = serve({ [PKG]: tags });
  expect((await resolveDepRanges(source.url, [PKG], 'alpha')).get(PKG)).toBe('0.25.0-alpha.1');
  expect(askedTags(source.asked)).toEqual(['alpha', 'beta', 'latest', 'rc']);
});

it('写项目时按依赖的次序交回写成 latest 的包：查询失败的，与标签上没有够成熟版本的都算', async () => {
  const plugin = '@aalis/plugin-demo';
  // core 的查询失败；runtime 的 latest 指着 beta、没有 rc 标签；插件取到 rc
  const source = serve({ '@aalis/runtime': { latest: '0.24.0-beta.3' }, [plugin]: { rc: '0.25.0-rc.1' } });
  const served = globalThis.fetch;
  vi.stubGlobal('fetch', async (url: string) =>
    url.includes('/@aalis/core/') ? new Response('busy', { status: 503 }) : served(url),
  );
  const dir = await mkdtemp(join(tmpdir(), 'aalis-latest-'));
  try {
    const latest = await writeProject(
      { template, projectName: 'my-bot', plan: { tier: 'bare' }, enabled: new Set([plugin]), probe: null, ui: 'zh-CN' },
      { dir, registry: source.url, channel: 'rc' },
    );
    expect(latest).toEqual(['@aalis/core', '@aalis/runtime']);
    const { dependencies } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf-8'));
    expect(dependencies).toEqual({ '@aalis/core': 'latest', '@aalis/runtime': 'latest', [plugin]: '0.25.0-rc.1' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
