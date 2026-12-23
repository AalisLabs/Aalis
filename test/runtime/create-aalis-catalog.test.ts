import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { collect } from '../../packages/create-aalis/src/cli.js';
import template from '../../packages/template/src/index.js';
import { officialPlugins, pluginSet } from '../../packages/template/src/plugins.js';

const plugin = (name: string) => ({ package: { name, keywords: ['aalis-plugin'] } });

describe('full 档要装的官方插件', () => {
  it('只保留官方作用域里的插件名，顺序与检索结果一致', () => {
    expect(officialPlugins(['@aalis/plugin-z', 'community', '@example/plugin-a', '@aalis/plugin-a'])).toEqual([
      '@aalis/plugin-z',
      '@aalis/plugin-a',
    ]);
  });

  it('没有检索到插件时返回空数组', () => {
    expect(officialPlugins([])).toEqual([]);
  });

  it('排除随模板安装的系统沙箱包', () => {
    expect(
      officialPlugins(['@aalis/plugin-sandbox-os', '@aalis/plugin-code-sandbox-os', '@aalis/plugin-mcp-client']),
    ).toEqual(['@aalis/plugin-mcp-client']);
  });
});

const fullOptions = {
  name: 'unwritten-demo',
  tier: 'full',
  advanced: false,
  force: false,
  system: 'zh-CN',
  registry: 'https://example.invalid',
  loadTemplate: async () => ({ ...template, lancedbSupported: () => false }),
} as const;

function stubSearch(fetchPage: (url: string) => Promise<Response>) {
  vi.stubGlobal('fetch', fetchPage);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
}

it('full 按条目的关键词确认插件身份，包名和检索条件不能代替关键词', async () => {
  stubSearch(async () =>
    Response.json({
      objects: [
        { package: { name: '@aalis/plugin-example' } },
        { package: { name: '@aalis/plugin-fake', keywords: ['aalis-plugin-other'] } },
        { package: { name: '@aalis/api-example', keywords: ['extra', 'aalis-plugin'] } },
      ],
    }),
  );
  expect((await collect(undefined, fullOptions)).plan).toEqual({ tier: 'full', catalog: ['@aalis/api-example'] });
});

it('full 按原始条数翻过部分重叠的页，按所有包的不同名称判断收齐', async () => {
  const pages = [
    ['community', '@aalis/plugin-first'],
    ['@aalis/plugin-first', '@aalis/plugin-second'],
    ['@aalis/plugin-last'],
  ];
  const offsets: number[] = [];
  stubSearch(async url => {
    offsets.push(Number(new URL(url).searchParams.get('from')));
    return Response.json({ total: 4, objects: pages.shift()?.map(plugin) });
  });
  const result = await collect(undefined, fullOptions);
  expect(result.plan).toEqual({
    tier: 'full',
    catalog: ['@aalis/plugin-first', '@aalis/plugin-second', '@aalis/plugin-last'],
  });
  expect(offsets).toEqual([0, 2, 4]);
});

it.each([
  [100, 101, [0, 100]],
  [40, 101, [0, 40, 80]],
  [100, undefined, [0, 100]],
] as const)('full 按实际条数翻页，每页最多 %i 条、总数为 %s 时也装上末页的官方插件', async (size, total, expected) => {
  const items = [
    ...Array.from({ length: 100 }, (_, i) => plugin(`@aalis/plugin-example-${i}`)),
    plugin('@aalis/plugin-draw'),
  ];
  const offsets: number[] = [];
  stubSearch(async url => {
    const query = new URL(url).searchParams;
    const from = Number(query.get('from'));
    offsets.push(from);
    const count = Math.min(size, Number(query.get('size')));
    return Response.json({ total, objects: items.slice(from, from + count) });
  });
  const answers = await collect(undefined, fullOptions);
  expect(answers.enabled.has('@aalis/plugin-draw')).toBe(true);
  expect(answers.plan).toMatchObject({ catalog: items.map(item => item.package.name) });
  expect(offsets).toEqual(expected);
});

it.each([
  [200, []],
  [200, [{}]],
  [200, [plugin('@aalis/plugin-example')]],
  [503, [plugin('@aalis/plugin-draw')]],
] as const)('full 后续页检索失败、内容无效或没有新包名时使用完整离线目录（%i，%j）', async (status, objects) => {
  const fetchPage = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ total: 2, objects: [plugin('@aalis/plugin-example')] }))
    .mockResolvedValueOnce(Response.json({ total: 2, objects }, { status }));
  stubSearch(fetchPage);
  const answers = await collect(undefined, fullOptions);
  const offline = { tier: 'full', catalog: null } as const;
  expect(answers.plan).toEqual(offline);
  expect(answers.enabled).toEqual(pluginSet(offline, false));
  expect(fetchPage).toHaveBeenCalledTimes(2);
});

it.each([
  null,
  {},
  { objects: [plugin('@aalis/plugin-example')], total: 1.5 },
  { objects: [plugin('@aalis/plugin-example')], total: 0 },
  { objects: {} },
  { objects: [{}] },
  { objects: [{ package: { name: 'a b' } }] },
  { objects: [{ package: { name: 'valid', keywords: 'word' } }] },
  { objects: [{ package: { name: 'valid', keywords: [2] } }] },
])('full 遇到损坏的检索响应 %j 应回退到静态表', async data => {
  const fetchPage = vi.fn().mockResolvedValueOnce(Response.json(data));
  stubSearch(fetchPage);
  await expect(collect(undefined, fullOptions)).resolves.toMatchObject({ plan: { tier: 'full', catalog: null } });
  expect(fetchPage).toHaveBeenCalledTimes(1);
});

it('full 只收目录中的官方插件并保留显式指定的语言顺序', async () => {
  stubSearch(async () =>
    Response.json({
      objects: [
        plugin('@aalis/plugin-sample'),
        plugin('@sample/plugin-demo'),
        { package: { name: '@aalis/api-tools', keywords: ['aalis-api'] } },
        { package: { name: '@aalis/plugin-unknown' } },
      ],
    }),
  );
  const languages = ['en', 'zh-CN'];
  const result = await collect(undefined, { ...fullOptions, languages });
  expect(result).toMatchObject({ plan: { tier: 'full', catalog: ['@aalis/plugin-sample'] }, languages });
});
