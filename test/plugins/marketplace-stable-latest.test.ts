import { describe, expect, it } from 'vitest';
import { selectMarketVersion } from '../../packages/plugin-webui-server/src/routes/marketplace.js';

describe('stable marketplace selection', () => {
  it('市场只按首个预发布标记归渠道，后续的 alpha 和 beta 不改变归属', () => {
    const versions = { '1.0.0': {}, '2.0.0-next.1-beta.2': {}, '3.0.0-rc-alpha': {}, '2.0.0-beta-canary.1': {} };
    expect(selectMarketVersion({ versions }, 'beta')).toBe('1.0.0');
    expect(selectMarketVersion({ versions }, 'prerelease')).toBe('1.0.0');
    const beta = '2.0.0-BETA.1-alpha';
    expect(selectMarketVersion({ versions: { [beta]: {}, '3.0.0-alpha-beta': {} } }, 'beta')).toBe(beta);
  });

  it('构建元数据中的连字符和渠道名不参与渠道判定', () => {
    for (const version of ['1.0.0+build-1', '1.0.0+build-beta.1', '1.0.0+build-alpha']) {
      expect(selectMarketVersion({ versions: { [version]: {} } }, 'stable')).toBe(version);
    }
    const beta = '1.0.0-beta+build-alpha';
    expect(selectMarketVersion({ versions: { [beta]: {} } }, 'beta')).toBe(beta);
  });

  it('默认档取 latest 标签指的那一版，带不带预发布号都取；没有 latest 或它不是版本号时取最高的正式版', () => {
    const versions = { '1.2.0': {}, '1.4.0': {}, '2.0.0-rc.1': {}, '2.1.0-alpha.1': {} };
    const latest = (tag: string) => ({ 'dist-tags': { latest: tag }, versions });
    for (const tag of ['1.2.0', '2.0.0-rc.1', '2.1.0-alpha.1', '2.2.0-next.1']) {
      expect(selectMarketVersion(latest(tag), 'stable')).toBe(tag);
    }
    expect(selectMarketVersion({ versions }, 'stable')).toBe('1.4.0');
    expect(selectMarketVersion(latest('v2.0.0'), 'stable')).toBe('1.4.0');
    expect(selectMarketVersion({ versions: { '2.0.0-alpha.1': {}, '2.0.0-beta.2': {} } }, 'stable')).toBeUndefined();
  });

  it('含 RC、Beta 档收 rc、beta 与正式版，含全部预发布档再收 alpha，各取最高；认不出的预发布号哪档都不收', () => {
    const packument = {
      'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': {}, '1.1.0-beta.3': {}, '1.1.0-rc.1': {}, '1.2.0-alpha.1': {}, '1.3.0-next.1': {} },
    };
    expect(selectMarketVersion(packument, 'stable')).toBe('1.0.0');
    expect(selectMarketVersion(packument, 'beta')).toBe('1.1.0-rc.1');
    expect(selectMarketVersion(packument, 'prerelease')).toBe('1.2.0-alpha.1');
    const stableHighest = { ...packument, versions: { ...packument.versions, '1.5.0': {} } };
    expect(selectMarketVersion(stableHighest, 'beta')).toBe('1.5.0');
    expect(selectMarketVersion(stableHighest, 'prerelease')).toBe('1.5.0');
  });

  it('latest 标签的值不是字符串时当作没有 latest', () => {
    const packument = { 'dist-tags': { latest: 5 as never }, versions: { '1.0.0': {}, '1.1.0-rc.1': {} } };
    expect(selectMarketVersion(packument, 'stable')).toBe('1.0.0');
    expect(selectMarketVersion(packument, 'beta')).toBe('1.1.0-rc.1');
  });

  it('版本表里没有 latest 指的版本时，收它的档照样把它算进去', () => {
    expect(selectMarketVersion({ 'dist-tags': { latest: '1.2.0' } }, 'beta')).toBe('1.2.0');
    expect(selectMarketVersion({ 'dist-tags': { latest: '1.3.0-rc.1' }, versions: { '1.2.0': {} } }, 'beta')).toBe(
      '1.3.0-rc.1',
    );
    expect(selectMarketVersion({ 'dist-tags': { latest: '1.3.0-alpha.1' }, versions: { '1.2.0': {} } }, 'beta')).toBe(
      '1.2.0',
    );
  });
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { registerMarketplaceRoutes } from '../../packages/plugin-webui-server/src/routes/marketplace.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { silentLogger } from '../helpers/silent-logger.js';

/** 搜索与安装源都是替身：检索结果只有 zz-demo 一个插件，安装源按 packument 回整份文档与 latest 那一版的清单 */
function mountMarket(packument: { 'dist-tags': { latest: string }; versions: Record<string, unknown> }) {
  const appDir = mkdtempSync(join(tmpdir(), 'aalis-market-channel-'));
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ dependencies: {} }));
  const install = vi.fn(async () => ({ ok: true }));
  const update = vi.fn(async () => ({ ok: true }));
  const network = {
    fetchFixed: async (url: string) => {
      if (url.includes('/-/v1/search'))
        return Response.json({
          objects: new URL(url).searchParams.get('text')?.startsWith('keywords:aalis-plugin')
            ? [{ package: { name: 'zz-demo', keywords: ['aalis-plugin'] } }]
            : [],
        });
      if (url.endsWith('/zz-demo/latest')) return Response.json(packument.versions[packument['dist-tags'].latest]);
      if (url.endsWith('/zz-demo')) return Response.json(packument);
      return new Response('missing', { status: 404 });
    },
  };
  const { expressApp, invoke } = captureRoutes();
  registerMarketplaceRoutes(
    expressApp,
    {
      logger: silentLogger(),
      plugins: fixedRef({ getStatus: () => [] } as never),
      services: { inspect: () => [] },
      packageManager: fixedRef({
        registry: async () => 'https://install.invalid',
        install,
        update,
        serviceDependents: () => [],
      } as never),
      appDir,
      network: network as never,
    } as never,
    'https://search.invalid',
    () => new Map(),
    () => {},
  );
  const card = async (channel: string) =>
    (
      (await invoke('GET /api/marketplace', { query: { q: '', channel } })).body as {
        packages: Array<{ version: string }>;
      }
    ).packages[0].version;
  /** 这一档的版本表：每行的版本号与成熟度 */
  const list = async (channel: string) =>
    (
      (await invoke('GET /api/marketplace/versions', { query: { name: 'zz-demo', channel } })).body as {
        versions: Array<{ version: string; maturity: string }>;
      }
    ).versions.map(row => [row.version, row.maturity]);
  const installStatus = async (version: string, channel: string) =>
    (await invoke('POST /api/marketplace/install', { body: { name: 'zz-demo', version, channel } })).status;
  const updateStatus = async (version: string, channel: string) =>
    (await invoke('POST /api/marketplace/update', { body: { targets: [{ name: 'zz-demo', version }], channel } }))
      .status;
  return {
    invoke,
    install,
    update,
    card,
    list,
    installStatus,
    updateStatus,
    close: () => rmSync(appDir, { recursive: true }),
  };
}

it('latest 挂着 rc 时，默认档的卡片、依赖图与按版本装、更新都用它', async () => {
  const market = mountMarket({
    'dist-tags': { latest: '2.0.0-rc.1' },
    versions: {
      '1.4.0': { version: '1.4.0', dependencies: { '@aalis/stable-dep': '^1.0.0' } },
      '2.0.0-rc.1': { version: '2.0.0-rc.1', dependencies: { '@aalis/rc-dep': '^1.0.0' } },
    },
  });
  try {
    expect(await market.card('stable')).toBe('2.0.0-rc.1');
    const graph = (
      await market.invoke('GET /api/marketplace/depgraph', { query: { name: 'zz-demo', version: '2.0.0-rc.1' } })
    ).body as { upstream: { children: Array<{ name: string }> } };
    expect(graph.upstream.children.map(node => node.name)).toContain('@aalis/rc-dep');
    expect(await market.installStatus('2.0.0-rc.1', 'stable')).toBe(200);
    expect(market.install).toHaveBeenCalledWith('zz-demo@2.0.0-rc.1');
    expect(await market.updateStatus('2.0.0-rc.1', 'stable')).toBe(200);
    expect(await market.installStatus('1.4.0', 'stable')).toBe(200);
  } finally {
    market.close();
  }
});

it('latest 标签的值不是字符串时，按版本装与更新照样核对，不当成服务端出错', async () => {
  const market = mountMarket({ 'dist-tags': { latest: 5 as never }, versions: { '1.0.0': { version: '1.0.0' } } });
  try {
    expect(await market.installStatus('1.0.0', 'stable')).toBe(200);
    expect(await market.updateStatus('1.0.0', 'stable')).toBe(200);
  } finally {
    market.close();
  }
});

const RELEASED = ['0.9.0', '1.0.0', '1.1.0-beta.1', '1.2.0-rc.1', '1.3.0-alpha.1', '1.4.0-next.1'];
/** 含 RC、Beta 与含全部预发布两档的版本表：不随 latest 指着哪一版变 */
const BETA_ROWS = [
  ['1.2.0-rc.1', 'rc'],
  ['1.1.0-beta.1', 'beta'],
  ['1.0.0', 'stable'],
  ['0.9.0', 'stable'],
];
const PRERELEASE_ROWS = [['1.3.0-alpha.1', 'alpha'], ...BETA_ROWS];

it.each([
  ['比最高的正式版旧的正式版', '0.9.0', []],
  ['rc', '1.2.0-rc.1', [['1.2.0-rc.1', 'rc']]],
  ['alpha', '1.3.0-alpha.1', [['1.3.0-alpha.1', 'alpha']]],
  ['认不出的预发布号', '1.4.0-next.1', [['1.4.0-next.1', 'other']]],
])('latest 指着%s：默认档取它、版本表只另收它，另两档按各自收的版本选与列，卡片选出的都在版本表里', async (_name, latest, extra) => {
  const market = mountMarket({
    'dist-tags': { latest },
    versions: Object.fromEntries(RELEASED.map(v => [v, { version: v }])),
  });
  try {
    expect(await market.card('stable')).toBe(latest);
    expect(await market.list('stable')).toEqual([...extra, ['1.0.0', 'stable'], ['0.9.0', 'stable']]);
    expect(await market.card('beta')).toBe('1.2.0-rc.1');
    expect(await market.list('beta')).toEqual(BETA_ROWS);
    expect(await market.card('prerelease')).toBe('1.3.0-alpha.1');
    expect(await market.list('prerelease')).toEqual(PRERELEASE_ROWS);
  } finally {
    market.close();
  }
});

it('版本表不给渠道时按默认档列', async () => {
  const market = mountMarket({
    'dist-tags': { latest: '1.3.0-alpha.1' },
    versions: Object.fromEntries(RELEASED.map(v => [v, { version: v }])),
  });
  try {
    const { body } = await market.invoke('GET /api/marketplace/versions', { query: { name: 'zz-demo' } });
    expect((body as { versions: Array<{ version: string }> }).versions.map(row => row.version)).toEqual([
      '1.3.0-alpha.1',
      '1.0.0',
      '0.9.0',
    ]);
  } finally {
    market.close();
  }
});

it.each([
  ['正式版', '1.0.0'],
  ['rc', '1.1.0-rc.1'],
  ['alpha', '1.2.0-alpha.1'],
  ['认不出的预发布号', '1.3.0-next.1'],
])('latest 指着%s时各档按渠道核对要装、要更新的版本：默认档收正式版与 latest 指的那一版，含 RC、Beta 档收正式版与 rc、beta，含全部预发布档再收 alpha', async (_name, latest) => {
  const all = ['1.0.0', '1.1.0-beta.3', '1.1.0-rc.1', '1.2.0-alpha.1', '1.3.0-next.1'];
  const market = mountMarket({
    'dist-tags': { latest },
    versions: Object.fromEntries(all.map(v => [v, { version: v }])),
  });
  try {
    const allowed = async (channel: string) => {
      const out: string[] = [];
      for (const version of all) {
        const status = await market.installStatus(version, channel);
        expect(await market.updateStatus(version, channel)).toBe(status);
        if (status === 200) out.push(version);
      }
      return out;
    };
    expect(await allowed('stable')).toEqual(all.filter(version => version === '1.0.0' || version === latest));
    expect(await allowed('beta')).toEqual(['1.0.0', '1.1.0-beta.3', '1.1.0-rc.1']);
    expect(await allowed('prerelease')).toEqual(['1.0.0', '1.1.0-beta.3', '1.1.0-rc.1', '1.2.0-alpha.1']);
  } finally {
    market.close();
  }
});
