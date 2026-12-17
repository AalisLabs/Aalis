import { describe, expect, it } from 'vitest';
import { selectMarketVersion } from '../../packages/plugin-webui-server/src/routes/marketplace.js';

describe('stable marketplace selection', () => {
  it('市场只按首个预发布标记归渠道，后续的 alpha 和 beta 不改变归属', () => {
    const versions = { '1.0.0': {}, '2.0.0-rc.1-beta.2': {}, '3.0.0-rc-alpha': {}, '2.0.0-beta-canary.1': {} };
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

  it('正式渠道优先取 latest 标记的正式版，标签无效时取最高正式版，beta 渠道也纳入仅有标签的正式版', () => {
    const versions = { '1.2.0': {}, '1.4.0': {}, '2.0.0-beta.2': {} };
    expect(selectMarketVersion({ 'dist-tags': { latest: '1.2.0' } }, 'beta')).toBe('1.2.0');
    expect(selectMarketVersion({ 'dist-tags': { latest: '1.2.0' }, versions }, 'stable')).toBe('1.2.0');
    expect(selectMarketVersion({ 'dist-tags': { latest: '2.0.0-beta.2' }, versions }, 'stable')).toBe('1.4.0');
  });
  it('does not treat beta or alpha as stable when no stable exists', () => {
    const onlyPreview = {
      'dist-tags': { latest: '2.0.0-beta.2' },
      versions: { '2.0.0-alpha.1': {}, '2.0.0-beta.2': {} },
    };
    expect(selectMarketVersion(onlyPreview, 'stable')).toBeUndefined();
    expect(selectMarketVersion(onlyPreview, 'beta')).toBe('2.0.0-beta.2');
    expect(selectMarketVersion(onlyPreview, 'prerelease')).toBe('2.0.0-beta.2');
  });
  it('keeps alpha behind explicit prerelease opt-in and ignores unrelated prerelease tags', () => {
    const packument = {
      'dist-tags': { latest: '2.2.0-rc.1' },
      versions: {
        '1.0.0': {},
        '2.0.0-beta.2': {},
        '2.1.0-alpha.1': {},
        '2.2.0-rc.1': {},
      },
    };
    expect(selectMarketVersion(packument, 'stable')).toBe('1.0.0');
    expect(selectMarketVersion(packument, 'beta')).toBe('2.0.0-beta.2');
    expect(selectMarketVersion(packument, 'prerelease')).toBe('2.1.0-alpha.1');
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

it('uses the same stable version for the card, preflight and exact install, and never offers preview-only latest as stable', async () => {
  const appDir = mkdtempSync(join(tmpdir(), 'aalis-stable-market-'));
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ dependencies: {} }));
  const install = vi.fn(async () => ({ ok: true }));
  let packument = {
    'dist-tags': { latest: '2.0.0-beta.2' },
    versions: {
      '1.4.0': { version: '1.4.0', dependencies: { '@aalis/stable-dep': '^1.0.0' } },
      '2.0.0-beta.2': { version: '2.0.0-beta.2', dependencies: { '@aalis/beta-dep': '^1.0.0' } },
    },
  };
  const urls: string[] = [];
  const network = {
    fetchFixed: async (url: string) => {
      urls.push(url);
      if (url.includes('/-/v1/search'))
        return Response.json({
          objects: new URL(url).searchParams.get('text')?.startsWith('keywords:aalis-plugin')
            ? [{ package: { name: 'zz-stable', version: '2.0.0-beta.2', keywords: ['aalis-plugin'] } }]
            : [],
        });
      if (url.endsWith('/zz-stable/latest')) return Response.json({ version: '2.0.0-beta.2' });
      if (url.endsWith('/zz-stable')) return Response.json(packument);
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
        serviceDependents: () => [],
      } as never),
      appDir,
      network: network as never,
    } as never,
    'https://search.invalid',
    () => new Map(),
    () => {},
  );
  try {
    const card = (await invoke('GET /api/marketplace', { query: { q: '' } })).body as {
      packages: Array<{ version: string }>;
    };
    expect(card.packages[0].version).toBe('1.4.0');
    expect(urls).toContain('https://install.invalid/zz-stable/latest');
    expect(urls).toContain('https://install.invalid/zz-stable');
    const graph = (await invoke('GET /api/marketplace/depgraph', { query: { name: 'zz-stable', version: '1.4.0' } }))
      .body as { upstream: { children: Array<{ name: string }> } };
    expect(graph.upstream.children.map(node => node.name)).toContain('@aalis/stable-dep');
    expect(
      (
        await invoke('POST /api/marketplace/install', {
          body: { name: 'zz-stable', version: '1.4.0', channel: 'stable' },
        })
      ).status,
    ).toBe(200);
    expect(install).toHaveBeenCalledWith('zz-stable@1.4.0');
    packument = { ...packument, versions: { '2.0.0-beta.2': packument.versions['2.0.0-beta.2'] } } as typeof packument;
    const onlyPreview = (await invoke('GET /api/marketplace', { query: { q: '', fresh: '1' } })).body as {
      packages: Array<{ version: string }>;
    };
    expect(onlyPreview.packages[0].version).toBe('');
    expect(
      (
        await invoke('POST /api/marketplace/install', {
          body: { name: 'zz-stable', version: '2.0.0-beta.2', channel: 'stable' },
        })
      ).status,
    ).toBe(409);
  } finally {
    rmSync(appDir, { recursive: true, force: true });
  }
});
