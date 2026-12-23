import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerMarketplaceRoutes } from '../../packages/plugin-webui-server/src/routes/marketplace.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 市场列表的类型与安装状态筛选：在线的检索结果与检索源不可达时的离线降级（只列本地已装的）按同一套规则筛。
// 类型按类型关键词分（同时带几类的按 classifyPackage 定的那一类），system 是 plugin 与 interface 之外的各类；
// 安装状态计入运行中的插件与本地扫描到的包。安装源上选中的那一版没有清单时，卡片的最新版按未知算。
// ════════════════════════════════════════════════════════════

/** 检索源上的包：本地装了的带 local */
const PACKAGES = [
  { name: 'zz-plugin-on', keywords: ['aalis-plugin'], local: true },
  { name: 'zz-plugin-off', keywords: ['aalis-plugin'], local: false },
  /** 同时带插件与契约两类关键词：按契约算 */
  { name: 'zz-api-plugin', keywords: ['aalis-plugin', 'aalis-api'], local: false },
  { name: 'zz-api-on', keywords: ['aalis-api'], local: true },
  { name: 'zz-util-off', keywords: ['aalis-util'], local: false },
  { name: 'zz-schema-off', keywords: ['aalis-schema'], local: false },
  { name: 'zz-ui-on', keywords: ['aalis-interface'], local: true },
];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 挂上市场路由；fetchFixed 是检索源与安装源，local 是本地扫描出的包 */
function market(fetchFixed: (url: string) => Promise<Response>, local: typeof PACKAGES = []) {
  const appDir = mkdtempSync(join(tmpdir(), 'aalis-market-filters-'));
  dirs.push(appDir);
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ dependencies: {} }));
  const { expressApp, invoke } = captureRoutes();
  registerMarketplaceRoutes(
    expressApp,
    {
      logger: silentLogger(),
      plugins: fixedRef({ getStatus: () => [{ name: 'zz-plugin-on' }] } as never),
      services: { inspect: () => [] },
      packageManager: fixedRef({ registry: async () => 'https://install.invalid' } as never),
      appDir,
      network: { fetchFixed },
    } as never,
    'https://search.invalid',
    () =>
      new Map(
        local.map(({ name, keywords }) => [
          name,
          { dir: '/zz', version: '1.0.0', keywords, provides: [], deps: [] as string[] },
        ]),
      ),
    () => {},
  );
  return async (query: Record<string, string>) =>
    (await invoke('GET /api/marketplace', { query: { q: '', ...query } })).body as {
      packages: Array<{ name: string; version: string }>;
    };
}

/** 检索源按类型关键词交出带它的包；安装源上每个包都只有 1.0.0 */
async function online(url: string): Promise<Response> {
  if (url.includes('/-/v1/search')) {
    const keyword = (new URL(url).searchParams.get('text') ?? '').replace('keywords:', '');
    return Response.json({
      objects: PACKAGES.filter(p => p.keywords.includes(keyword)).map(({ name, keywords }) => ({
        package: { name, version: '1.0.0', keywords },
      })),
    });
  }
  return Response.json({ version: '1.0.0' });
}

const offline = async () => new Response('offline', { status: 503 });

const names = (body: { packages: Array<{ name: string }> }) => body.packages.map(p => p.name).sort();

describe('市场列表的筛选', () => {
  it('在线按类型与安装状态筛，扫描目录外已加载的插件也算已装', async () => {
    const list = market(
      online,
      PACKAGES.filter(p => p.local && p.name !== 'zz-plugin-on'),
    );
    expect(names(await list({ kind: 'plugin' }))).toEqual(['zz-plugin-off', 'zz-plugin-on']);
    expect(names(await list({ kind: 'system' }))).toEqual([
      'zz-api-on',
      'zz-api-plugin',
      'zz-schema-off',
      'zz-util-off',
    ]);
    expect(names(await list({ kind: 'interface' }))).toEqual(['zz-ui-on']);
    expect(names(await list({ status: 'installed' }))).toEqual(['zz-api-on', 'zz-plugin-on', 'zz-ui-on']);
    expect(names(await list({ status: 'available' }))).toEqual([
      'zz-api-plugin',
      'zz-plugin-off',
      'zz-schema-off',
      'zz-util-off',
    ]);
    expect(names(await list({ kind: 'system', status: 'available' }))).toEqual([
      'zz-api-plugin',
      'zz-schema-off',
      'zz-util-off',
    ]);
  });

  it('离线降级：本地已装的按同一套类型与安装状态筛', async () => {
    const list = market(
      offline,
      PACKAGES.filter(p => p.local),
    );
    expect(names(await list({}))).toEqual(['zz-api-on', 'zz-plugin-on', 'zz-ui-on']);
    expect(names(await list({ kind: 'plugin' }))).toEqual(['zz-plugin-on']);
    expect(names(await list({ kind: 'system' }))).toEqual(['zz-api-on']);
    expect(names(await list({ kind: 'interface' }))).toEqual(['zz-ui-on']);
    expect(names(await list({ status: 'installed' }))).toEqual(['zz-api-on', 'zz-plugin-on', 'zz-ui-on']);
    expect(names(await list({ status: 'available' }))).toEqual([]);
  });
});

describe('卡片的最新版', () => {
  it('安装源上选中的那一版没有清单（不在版本表里、是 null、不是对象）时按未知算，有清单的照给', async () => {
    const packuments: Record<string, unknown> = {
      'zz-ok': { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': {} } },
      'zz-missing': { 'dist-tags': { latest: '1.0.0' }, versions: {} },
      'zz-null': { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': null } },
      'zz-text': { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': 'x' } },
    };
    const list = market(async url => {
      if (url.includes('/-/v1/search')) {
        const plugins = new URL(url).searchParams.get('text') === 'keywords:aalis-plugin';
        return Response.json({
          objects: plugins
            ? Object.keys(packuments).map(name => ({ package: { name, version: '1.0.0', keywords: ['aalis-plugin'] } }))
            : [],
        });
      }
      return Response.json(packuments[url.slice('https://install.invalid/'.length)]);
    });
    // 预发布渠道直接读版本表
    const { packages } = await list({ channel: 'beta' });
    expect(Object.fromEntries(packages.map(p => [p.name, p.version]))).toEqual({
      'zz-ok': '1.0.0',
      'zz-missing': '',
      'zz-null': '',
      'zz-text': '',
    });
  });
});
