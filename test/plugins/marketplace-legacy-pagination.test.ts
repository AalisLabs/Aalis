import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerMarketplaceRoutes } from '../../packages/plugin-webui-server/src/routes/marketplace.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { captureRoutes } from '../fixtures/webui-routes.js';

const names = Array.from({ length: 12 }, (_, i) => `zz-market-${String(i + 1).padStart(2, '0')}`);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function market(offline: boolean) {
  const appDir = mkdtempSync(join(tmpdir(), 'aalis-market-pages-'));
  dirs.push(appDir);
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ dependencies: {} }));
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
          if (url.includes('/-/v1/search'))
            return offline
              ? new Response('offline', { status: 503 })
              : Response.json({
                  objects: new URL(url).searchParams.get('text')?.startsWith('keywords:aalis-plugin')
                    ? names.map(name => ({ package: { name, version: '1.0.0', keywords: ['aalis-plugin'] } }))
                    : [],
                });
          return Response.json({ version: '1.0.0' });
        },
      },
    } as never,
    () => (_req: unknown, _res: unknown, next: () => void) => next(),
    'https://search.invalid',
    () => new Map(names.map(name => [name, { version: '1.0.0', keywords: ['aalis-plugin'], provides: [], deps: [] }])),
    () => {},
  );
  return async (page?: string, publisher?: string) => {
    const body = (
      await invoke('GET /api/marketplace', {
        query: { q: '', ...(page ? { page } : {}), ...(publisher ? { publisher } : {}) },
      })
    ).body as {
      packages: Array<{ name: string }>;
      total: number;
      pageSize?: number;
    };
    return body;
  };
}
// 带 page 时来源筛选先于分页与总数、每页十条，在线的情形见 marketplace-publisher.test.ts；不带 page 的（「开始使用」页这样取）
// 交回全部
describe('online market', () => {
  it('returns all results when page is omitted', async () => {
    expect((await market(false)()).packages.map(pkg => pkg.name)).toEqual(names);
  });
});
describe('offline market fallback', () => {
  it('returns all results when page is omitted, and ten per page when page is given', async () => {
    const get = market(true);
    expect((await get()).packages.map(pkg => pkg.name)).toEqual(names);
    expect((await get('1')).packages.map(pkg => pkg.name)).toEqual(names.slice(0, 10));
    expect((await get('2')).packages.map(pkg => pkg.name)).toEqual(names.slice(10));
  });
  it('applies publisher before pagination and total', async () => {
    const get = market(true);
    expect((await get('1', 'official')).packages).toEqual([]);
    expect((await get('1', 'official')).total).toBe(0);
    expect((await get('2', 'third-party')).packages.map(pkg => pkg.name)).toEqual(names.slice(10));
    expect((await get('2', 'third-party')).total).toBe(12);
  });
});
