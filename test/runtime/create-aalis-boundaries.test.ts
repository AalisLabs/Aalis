import { expect, it, vi } from 'vitest';
import { collect, ollamaHost } from '../../packages/create-aalis/src/cli.js';
import { renderIndexTs, validateNpmName } from '../../packages/create-aalis-plugin/src/cli.js';

it('插件名排除加载器明令不收的名字', () => {
  expect(['root', 'constructor', 'prototype'].filter(name => validateNpmName(name).ok)).toEqual([]);
});
it('合法插件生成的声明式页面 key 非空', () => {
  const packageName = 'plugin-';
  expect(validateNpmName(packageName).ok).toBe(true);
  expect(
    renderIndexTs({
      packageName,
      displayName: 'example',
      sourceLanguage: 'zh-CN',
      features: { webui: 'declarative', tool: false, command: false, sessionSetting: false },
    }),
  ).not.toContain("key: ''");
});

const fullOptions = {
  name: 'unwritten-demo',
  tier: 'full',
  advanced: false,
  force: false,
  lancedb: false,
  system: 'zh-CN',
  registry: 'https://example.invalid',
} as const;

it.each([
  null,
  {},
  { objects: {} },
  { objects: [{}] },
  { objects: [{ package: { name: 'a b' } }] },
  { objects: [{ package: { name: 'valid', keywords: 'word' } }] },
  { objects: [{ package: { name: 'valid', keywords: [2] } }] },
])('full 遇到损坏的检索响应 %j 应回退到静态表', async data => {
  vi.stubGlobal('fetch', async () => Response.json(data));
  try {
    await expect(collect(undefined, fullOptions)).resolves.toMatchObject({ plan: { tier: 'full', catalog: null } });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('full 只收目录中的官方插件并保留显式指定的语言顺序', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      objects: [
        { package: { name: '@aalis/plugin-sample', keywords: ['aalis-plugin'] } },
        { package: { name: '@sample/plugin-demo' } },
      ],
    }),
  );
  try {
    const languages = ['en', 'zh-CN'];
    const result = await collect(undefined, { ...fullOptions, languages });
    expect(result).toMatchObject({ plan: { tier: 'full', catalog: ['@aalis/plugin-sample'] }, languages });
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['ftp://localhost:11434', 'http://['])('OLLAMA_HOST 拒绝下游无法使用的地址 %s', host => {
  expect(() => ollamaHost(host)).toThrow(/OLLAMA_HOST/);
});
