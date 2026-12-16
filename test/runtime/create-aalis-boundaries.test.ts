import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { collect, ollamaHost, resolveDepRanges, writeProject } from '../../packages/create-aalis/src/cli.js';
import { renderIndexTs, validateNpmName } from '../../packages/create-aalis-plugin/src/cli.js';
import { deferred } from '../helpers/deferred.js';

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
        { package: { name: '@sample/plugin-demo', keywords: ['aalis-plugin'] } },
        { package: { name: '@aalis/api-tools', keywords: ['aalis-api'] } },
        { package: { name: '@aalis/plugin-unknown' } },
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

it.each([
  '0.01.2',
  `0.1.2-${'a'.repeat(251)}`,
  '0.1.2-01',
  '9007199254740992.0.0',
  '0.9007199254740992.0',
  '0.0.9007199254740992',
  '0.1.2-9007199254740992',
])('项目脚手架查不到有效版本 %s 时使用 latest', async version => {
  vi.stubGlobal('fetch', async () => Response.json({ version }));
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const deps = await resolveDepRanges('https://example.invalid', ['@aalis/example'], '0.1.0');
  expect(deps.get('@aalis/example')).toBe('latest');
});

it('项目脚手架未获覆盖许可时保留查询期间出现的用户文件', async () => {
  const dir = await mkdtemp(join(process.cwd(), 'zz-scaffold-'));
  const file = join(dir, 'package.json');
  const registry = 'https://example.invalid';
  onTestFinished(async () => {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });
  const answers = await collect(undefined, {
    name: basename(dir),
    tier: 'bare',
    advanced: false,
    force: false,
    lancedb: false,
    system: 'zh-CN',
    registry,
  });
  const gate = deferred();
  vi.stubGlobal('fetch', async () => {
    await gate.promise;
    return Response.json({ version: '0.1.0' });
  });
  const generating = writeProject(answers, { dir, registry });
  await writeFile(file, 'keep', { flag: 'wx' });
  gate.resolve();
  await expect(generating).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await readFile(file, 'utf8')).toBe('keep');
  await writeProject({ ...answers, force: true }, { dir, registry });
  expect(JSON.parse(await readFile(file, 'utf8')).name).toBe(answers.projectName);
});

it.skipIf(process.platform === 'win32')('强制生成时已有的数据目录与两个配置文件也只有自己能读', async () => {
  const dir = await mkdtemp(join(process.cwd(), 'zz-scaffold-'));
  const data = join(dir, 'data');
  const files = [join(data, 'secrets.yaml'), join(data, 'aalis.config.yaml')];
  onTestFinished(async () => {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(data);
  for (const file of files) await writeFile(file, '');
  await Promise.all([data, ...files].map(path => chmod(path, path === data ? 0o755 : 0o644)));
  vi.stubGlobal('fetch', async () => Response.json({ version: '0.1.0' }));
  await writeProject(
    { projectName: 'example', force: true, enabled: new Set(), plan: { tier: 'bare' }, probe: null, ui: 'zh-CN' },
    { dir, registry: 'https://example.invalid' },
  );
  const modes = await Promise.all([data, ...files].map(async path => (await stat(path)).mode & 0o777));
  expect(modes).toEqual([0o700, 0o600, 0o600]);
});
