import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { matchesQuery, registerMarketplaceRoutes } from '../../packages/plugin-webui-server/src/routes/marketplace.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { captureRoutes } from '../fixtures/webui-routes.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('按类型声明发现第三方插件，来源筛选后分页并报告不完整的目录', async () => {
  const appDir = mkdtempSync(join(tmpdir(), 'aalis-market-publisher-'));
  dirs.push(appDir);
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ dependencies: {} }));
  const third = Array.from({ length: 12 }, (_, i) => `community-plugin-${String(i + 1).padStart(2, '0')}`);
  const records = [
    { name: '@aalis/plugin-official', keywords: ['aalis-plugin'] },
    ...third.map(name => ({ name, keywords: ['aalis-plugin'] })),
    { name: 'looks-like-aalis-plugin', keywords: ['unrelated'] },
  ];
  let malformedIndex = false;
  const queries: string[] = [];
  const manifestUrls: string[] = [];
  const { expressApp, invoke } = captureRoutes();
  const logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return this;
    },
  };
  registerMarketplaceRoutes(
    expressApp as never,
    {
      logger,
      plugins: fixedRef({ getStatus: () => [] } as never),
      services: { inspect: () => [] },
      packageManager: fixedRef({ registry: async () => 'https://install.invalid' } as never),
      appDir,
      network: {
        fetchFixed: async (url: string) => {
          if (url.includes('/-/v1/search')) {
            const text = new URL(url).searchParams.get('text') ?? '';
            queries.push(text);
            if (text.startsWith('keywords:aalis-util')) {
              return malformedIndex
                ? Response.json({ message: 'unsupported' })
                : new Response('unavailable', { status: 503 });
            }
            return Response.json({
              total: records.length,
              objects: text.startsWith('keywords:aalis-plugin')
                ? records.map(p => ({ package: { ...p, version: '2.0.0-beta.1' } }))
                : [],
            });
          }
          manifestUrls.push(url);
          if (url.endsWith('/latest')) return Response.json({ version: '2.0.0-beta.1' });
          return Response.json({
            'dist-tags': { latest: '2.0.0-beta.1' },
            versions: {
              '1.0.0': { version: '1.0.0' },
              '2.0.0-beta.1': { version: '2.0.0-beta.1' },
            },
          });
        },
      },
    } as never,
    () => (_req: unknown, _res: unknown, next: () => void) => next(),
    'https://search.invalid',
    () => new Map(),
    () => {},
  );
  const get = async (publisher: string, page: string, channel = 'stable', q = '') =>
    (
      await invoke('GET /api/marketplace', {
        query: { publisher, page, channel, q },
      })
    ).body as {
      packages: Array<{ name: string; version: string; official: boolean }>;
      total: number;
      warning?: string;
    };
  expect((await get('official', '1', 'stable', 'official')).total).toBe(1);
  expect(manifestUrls).toHaveLength(2); // 只取唯一官方候选的 stable 清单
  const first = await get('third-party', '1');
  expect(first.total).toBe(12);
  expect(first.packages.map(p => p.name)).toEqual(third.slice(0, 10));
  expect(first.packages.every(p => !p.official && p.version === '1.0.0')).toBe(true);
  expect(first.warning).toBeTruthy();
  expect(first.warning).toContain('部分');
  const second = await get('third-party', '2');
  expect(second.packages.map(p => p.name)).toEqual(third.slice(10));
  expect((await get('official', '1')).packages.map(p => p.name)).toEqual(['@aalis/plugin-official']);
  expect((await get('all', '1', 'beta')).packages[0].version).toBe('2.0.0-beta.1');
  expect(queries).toContain('keywords:aalis-plugin');
  malformedIndex = true;
  expect((await get('third-party', '1')).warning).toContain('格式');
});

it('包名没有搜索词时仍匹配发布者与关键词', () => {
  expect(
    matchesQuery({ name: 'community-budget', author: 'fixture-author', keywords: ['aalis-plugin'] }, 'fixture-author'),
  ).toBe(true);
  expect(
    matchesQuery({ name: 'community-budget', author: 'fixture-author', keywords: ['aalis-plugin'] }, 'aalis-plugin'),
  ).toBe(true);
});
