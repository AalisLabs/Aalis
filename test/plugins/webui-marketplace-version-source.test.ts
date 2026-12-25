import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Network } from '../../packages/api-network/src/index.js';
import type { PackageManagerService } from '../../packages/api-package-manager/src/index.js';
import {
  definePlugin,
  type Logger,
  lifecycle,
  type PluginManagerService,
  pluginsService,
  type ServiceInfo,
  type ServiceSelection,
} from '../../packages/core/src/index.js';
import { registerMarketplaceRoutes } from '../../packages/plugin-webui-server/src/routes/marketplace.js';
import { hostedApp } from '../fixtures/app.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { boundNetwork } from '../helpers/bound-network.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 市场的检索源（marketplaceRegistry）只管「有哪些包」：多数镜像不支持 search，检索源常与安装源不同。
// 安装源提供可用版本与清单，卡片的显示名和服务优先取本地元数据。
// 检索结果另按搜索词在包名、描述、关键词与提供的服务上本地过滤。
// 全程替身：请求经网络服务，落到截下的 fetch，项目根是临时目录，不发真实请求。
// ════════════════════════════════════════════════════════════

const SEARCH = 'https://search.example.invalid';
const INSTALL = 'https://install.example.invalid';

vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, realpathSync: vi.fn(fs.realpathSync) };
});

/** 到源的请求经真的网络服务（直连），落到下面截下的 fetch */
let network: Network;
let stopNetwork: () => Promise<void>;
beforeAll(async () => {
  ({ network, stop: stopNetwork } = await boundNetwork());
});
afterAll(() => stopNetwork());

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

/** 检索源只给 aalis-plugin 一类结果；版本号一律 9.9.9，卡片若用了它测试就会红 */
const SEARCH_HITS = [
  { package: { name: 'zz-plugin-a', version: '9.9.9', description: 'Vector memory', keywords: ['aalis-plugin'] } },
  { package: { name: 'zz-plugin-c', version: '9.9.9', description: 'Browser tools', keywords: ['aalis-plugin'] } },
  // 检索结果是外来数据：不合法的包名不拼进安装源的地址
  { package: { name: '../zz-escape', version: '9.9.9', description: '', keywords: ['aalis-plugin'] } },
];

const PACKUMENTS: Record<string, unknown> = {
  [`${INSTALL}/zz-plugin-a`]: {
    'dist-tags': { latest: '1.1.0' },
    versions: {
      '0.9.0': { version: '0.9.0' },
      '1.1.0': { version: '1.1.0' },
    },
  },
  [`${INSTALL}/zz-plugin-a/latest`]: {
    name: 'zz-plugin-a',
    version: '1.1.0',
    displayName: '向量记忆（新版）',
    aalis: { service: { provides: ['zz-vec'] } },
  },
  [`${INSTALL}/zz-plugin-c/latest`]: {
    name: 'zz-plugin-c',
    version: '2.0.0',
    displayName: '网页工具',
    aalis: { service: { provides: ['embedding', { evil: true }] } },
  },
  [`${INSTALL}/zz-plugin-c`]: {
    'dist-tags': { latest: '2.0.0' },
    time: { '2.1.0-beta.10': '2026-12-07T08:00:00.000Z' },
    versions: {
      '2.0.0': { version: '2.0.0', peerDependencies: ['*'], aalis: { service: [] } },
      '2.1.0-beta.2': { version: '2.1.0-beta.2' },
      '2.2.0-alpha.1': { version: '2.2.0-alpha.1' },
      '2.1.0-beta.10': {
        version: '2.1.0-beta.10',
        dependencies: { '@aalis/core': '>=0.2.0 <1.0.0', '../bad': '*', 'bad-range': 1 },
        peerDependencies: { '@aalis/api-network': '>=0.2.0 <1.0.0' },
        optionalDependencies: { 'optional-lib': '^1.0.0' },
        aalis: { service: { required: ['network'], optional: ['memory'], provides: ['browser'] } },
      },
    },
  },
  [`${INSTALL}/@zz/api-b/latest`]: { name: '@zz/api-b', version: '0.2.0' },
  [`${INSTALL}/@zz/api-b`]: { 'dist-tags': { latest: '0.2.0' }, versions: { '0.2.0': { version: '0.2.0' } } },
  [`${INSTALL}/zz-plugin-remote`]: {
    'dist-tags': { latest: '3.0.0' },
    versions: {
      '3.0.0': { dependencies: { '@aalis/zz-dep': '^1.0.0' }, aalis: { service: { provides: ['zz-svc'] } } },
    },
  },
  [`${SEARCH}/zz-plugin-a/latest`]: { name: 'zz-plugin-a', version: '9.9.9' },
};

/** 本地已装的包：包名、版本、类型关键词、包清单声明提供的服务与显示名 */
const LOCAL = [
  ['zz-plugin-a', '1.0.0', 'aalis-plugin', ['zz-local'], '向量记忆'],
  ['@zz/api-b', '0.1.0', 'aalis-api', [], undefined],
] as const;

let project: string;
let requested: string[];

beforeEach(() => {
  // 项目根：根依赖声明两个 registry 来源的包，node_modules 里是本地已装版本
  project = mkdtempSync(join(tmpdir(), 'aalis-market-src-'));
  writeFileSync(
    join(project, 'package.json'),
    JSON.stringify({ dependencies: { 'zz-plugin-a': '^1.0.0', '@zz/api-b': '^0.1.0' } }),
  );
  // zz-plugin-a 本地这版只提供 zz-local；安装源上的新版另提供 zz-vec
  for (const [name, version, keyword, provides, displayName] of LOCAL) {
    mkdirSync(join(project, 'node_modules', name), { recursive: true });
    writeFileSync(
      join(project, 'node_modules', name, 'package.json'),
      JSON.stringify({ name, version, displayName, keywords: ['aalis', keyword], aalis: { service: { provides } } }),
    );
  }
  requested = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input);
    requested.push(url);
    if (url.startsWith(`${SEARCH}/-/v1/search`)) {
      const text = new URL(url).searchParams.get('text') ?? '';
      return json({ objects: text.startsWith('keywords:aalis-plugin') ? SEARCH_HITS : [] });
    }
    return url in PACKUMENTS ? json(PACKUMENTS[url]) : new Response('not found', { status: 404 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(project, { recursive: true, force: true });
});

/**
 * `local`：本地扫描出的包名（检索源不可达时的降级列表从这里取），声明的服务取 LOCAL 里的；`plugins`：已加载的插件；
 * `inspect`：服务登记的元数据，按解析顺序排
 */
function mount(
  packageManager: Pick<PackageManagerService, 'registry' | 'serviceDependents'> | undefined,
  local: string[] = [],
  plugins: ServiceSelection<PluginManagerService> = ref(),
  inspect: (name: string) => ServiceInfo[] = () => [],
  appDir = project,
) {
  const warns: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (msg: string) => void warns.push(msg),
    error() {},
    child: () => logger,
  };
  const { expressApp, invoke } = captureRoutes();
  registerMarketplaceRoutes(
    expressApp,
    {
      logger,
      plugins,
      services: { inspect },
      packageManager: fixedRef(packageManager as PackageManagerService | undefined),
      appDir,
      network,
    },
    SEARCH,
    () =>
      new Map(
        local.map(name => [
          name,
          {
            deps: name === 'zz-plugin-a' ? ['@aalis/local-dep'] : [],
            provides: [...(LOCAL.find(([n]) => n === name)?.[3] ?? [])],
          },
        ]),
      ),
    () => {},
  );
  const get = (path: string, query: Record<string, string> = {}, connection?: EventEmitter) =>
    invoke(`GET ${path}`, { query }, connection);
  const post = (path: string, body: unknown) => invoke(`POST ${path}`, { body });
  return { get, post, warns };
}

type Card = {
  name: string;
  version: string;
  category?: string;
  updatable: boolean;
  provides: string[];
  displayName?: string;
};

/** 市场列表里的系统组件 */
const systemOf = async (get: ReturnType<typeof mount>['get'], query: Record<string, string> = {}) =>
  (await get('/api/marketplace', { kind: 'system', ...query })).body as { packages: Card[]; warning?: string };

const installSource = { registry: async () => INSTALL, serviceDependents: () => [] };

describe('市场类型目录限流', () => {
  it('检索结果逐条核对，坏条目各告警一次，缓存中只留下匹配类别的正常包', async () => {
    const pkg = SEARCH_HITS[0].package;
    const broken = [
      null,
      {},
      { package: null },
      ...[
        { name: ['bad'] },
        { name: '' },
        { keywords: 'aalis-plugin' },
        { keywords: ['aalis-plugin', 1] },
        { description: {} },
        { date: [] },
        { license: 2 },
        { publisher: 'bad' },
        { publisher: { username: 1 } },
        { links: [] },
        { links: { npm: true } },
        { links: { homepage: 1 } },
        { links: { repository: {} } },
      ].map(fields => ({ package: { ...pkg, ...fields } })),
      ...[
        { score: null },
        { downloads: [] },
        { flags: true },
        { score: { final: 'bad' } },
        { downloads: { monthly: 'bad' } },
        { flags: { insecure: 'bad' } },
        { updated: {} },
      ].map(fields => ({ package: pkg, ...fields })),
    ];
    const valid = {
      package: { ...pkg, publisher: { username: 'author' }, links: { homepage: 'https://example.invalid' } },
      downloads: { monthly: 12 },
      flags: { insecure: 1 },
      score: { final: 0.8 },
    };
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        objects: [
          ...broken,
          valid,
          { package: { name: 'other', keywords: ['aalis-api'] } },
          { package: { name: 'uncategorized' }, score: {}, downloads: {}, flags: {} },
        ],
      }),
    );
    const { get, warns } = mount(installSource);
    for (let i = 0; i < 2; i++) {
      expect((await get('/api/marketplace', { kind: 'plugin' })).body).toMatchObject({
        total: 1,
        packages: [{ name: pkg.name, author: 'author', downloads: 12, insecure: true, score: 0.8 }],
      });
      expect(warns).toHaveLength(broken.length);
    }
  });

  it.each(['类型目录', '版本清单'])('先发起的%s后返回，不覆盖手动刷新已经写入的结果', async stage => {
    const slow = deferred<Response>();
    const reached = deferred();
    if (stage === '版本清单') vi.mocked(fetch).mockResolvedValueOnce(json({ objects: SEARCH_HITS }));
    vi.mocked(fetch).mockImplementationOnce(() => {
      reached.resolve();
      return slow.promise;
    });
    const { get } = mount(installSource);
    const list = (fresh = '0') => get('/api/marketplace', { kind: 'plugin', fresh });
    const first = list(stage === '类型目录' ? '1' : '0');
    await reached.promise;
    const refreshed = await list('1');
    const lateManifest = json({ version: '0.9.0' });
    if (stage === '类型目录') {
      // 限流只调整重试时间，不能把刚写入的目录当成更早发起的查询。
      vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 429 }));
      await list('1');
      vi.mocked(fetch).mockResolvedValueOnce(lateManifest);
      slow.resolve(json({ objects: [SEARCH_HITS[0]] }));
    } else slow.resolve(lateManifest);
    const late = await first;
    expect(late.body).toMatchObject({
      packages: expect.arrayContaining([expect.objectContaining({ name: 'zz-plugin-a', version: '0.9.0' })]),
    });
    expect(refreshed.body).toMatchObject({
      packages: expect.arrayContaining([expect.objectContaining({ name: 'zz-plugin-a', version: '1.1.0' })]),
    });
    vi.mocked(fetch).mockClear();
    const cached = (await list()).body as { packages: Card[] };
    expect(cached.packages).toEqual((refreshed.body as { packages: Card[] }).packages);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('写清单时释放过期的其他包，保留刷新后仍有效的清单', async () => {
    const { get } = mount(installSource);
    const time = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const load = async (name: string) => {
      vi.mocked(fetch).mockResolvedValueOnce(json({ objects: [{ package: { name, keywords: ['aalis-plugin'] } }] }));
      await get('/api/marketplace', { kind: 'plugin', fresh: '1' });
    };
    const key = (name: string) => `${INSTALL}|${name}|stable`;
    const writes = vi.spyOn(Map.prototype, 'set');
    await load('zz-plugin-a');
    const index = writes.mock.calls.findIndex(([k]) => k === key('zz-plugin-a'));
    const cache = writes.mock.contexts[index] as Map<string, unknown>;
    writes.mockRestore();
    await load('zz-plugin-c');
    expect([...cache.keys()]).toEqual([key('zz-plugin-a'), key('zz-plugin-c')]);
    time.mockReturnValue(31000);
    await load('zz-plugin-a');
    time.mockReturnValue(61000);
    await load('zz-third');
    expect([...cache.keys()]).toEqual([key('zz-plugin-a'), key('zz-third')]);
  });

  it('首次进入插件列表只请求插件索引，切换到系统组件只请求对应三类', async () => {
    const { get } = mount(installSource);
    const indexQueries = () =>
      requested.filter(url => url.includes('/-/v1/search')).map(url => new URL(url).searchParams.get('text'));
    await get('/api/marketplace', { kind: 'plugin', status: 'available', page: '1' });
    expect(indexQueries()).toEqual(['keywords:aalis-plugin']);
    await get('/api/marketplace', { kind: 'system', page: '1' });
    expect(indexQueries().sort()).toEqual([
      'keywords:aalis-api',
      'keywords:aalis-plugin',
      'keywords:aalis-schema',
      'keywords:aalis-util',
    ]);
  });

  it('翻页、过滤和搜索复用同一批类型目录，手动刷新重新获取', async () => {
    const { get } = mount(installSource);
    await get('/api/marketplace', { page: '1' });
    await get('/api/marketplace', { page: '2', kind: 'plugin' });
    await get('/api/marketplace', { q: 'memory' });
    expect(requested.filter(u => u.includes('/-/v1/search'))).toHaveLength(5);
    await get('/api/marketplace', { fresh: '1' });
    expect(requested.filter(u => u.includes('/-/v1/search'))).toHaveLength(10);
    vi.mocked(fetch).mockResolvedValueOnce(json({ objects: [] }));
    await get('/api/marketplace', { fresh: '1', kind: 'plugin' });
    expect((await get('/api/marketplace', { kind: 'plugin' })).body).toMatchObject({ packages: [], total: 0 });
  });

  it('429 期间保留成功快照并提示过期，限流窗口内刷新不再重试', async () => {
    const { get } = mount(installSource);
    await get('/api/marketplace');
    const original = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
      String(input).includes('/-/v1/search')
        ? new Response('', { status: 429, headers: { 'Retry-After': '30' } })
        : original(input, init),
    );
    const limited = (await get('/api/marketplace', { fresh: '1' })).body as { packages: Card[]; warning?: string };
    expect(limited.packages.some(p => p.name === 'zz-plugin-a')).toBe(true);
    expect(limited.warning).toMatch(/过期|不完整/);
    const count = requested.filter(u => u.includes('/-/v1/search')).length;
    await get('/api/marketplace', { fresh: '1' });
    expect(requested.filter(u => u.includes('/-/v1/search'))).toHaveLength(count);
  });

  it('首次遇到 429 时按本地名单降级，限流结束后可恢复目录', async () => {
    const original = globalThis.fetch;
    let limited = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
      limited && String(input).includes('/-/v1/search')
        ? new Response('', { status: 429, headers: { 'Retry-After': '0' } })
        : original(input, init),
    );
    const { get } = mount(installSource, ['zz-plugin-a']);
    const offline = (await get('/api/marketplace')).body as { packages: Card[]; warning?: string };
    expect(offline.warning).toMatch(/只能管理本地/);
    expect(offline.packages.map(p => p.name)).toContain('zz-plugin-a');
    limited = false;
    const recovered = (await get('/api/marketplace')).body as { packages: Card[]; warning?: string };
    expect(recovered.warning).toBeUndefined();
    expect(recovered.packages.map(p => p.name)).toContain('zz-plugin-c');
  });

  it('并发的迟到成功不会清除另一次请求确定的限流窗口', async () => {
    const original = globalThis.fetch;
    let pluginCalls = 0;
    const slow = deferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/-/v1/search') && new URL(url).searchParams.get('text') === 'keywords:aalis-plugin') {
        pluginCalls++;
        if (pluginCalls === 1) return slow.promise;
        return new Response('', { status: 429, headers: { 'Retry-After': '60' } });
      }
      return original(input, init);
    });
    const { get } = mount(installSource);
    const first = get('/api/marketplace');
    await expect.poll(() => pluginCalls).toBe(1);
    await get('/api/marketplace', { fresh: '1' });
    slow.resolve(json({ objects: SEARCH_HITS }));
    await first;
    await get('/api/marketplace', { fresh: '1' });
    expect(pluginCalls).toBe(2);
  });

  it('并发的迟到 429 保留另一请求刚写入的成功快照', async () => {
    const original = globalThis.fetch;
    let pluginCalls = 0;
    const slow = deferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/-/v1/search') && new URL(url).searchParams.get('text') === 'keywords:aalis-plugin') {
        pluginCalls++;
        if (pluginCalls === 1) return slow.promise;
      }
      return original(input, init);
    });
    const { get } = mount(installSource);
    const first = get('/api/marketplace');
    await expect.poll(() => pluginCalls).toBe(1);
    await get('/api/marketplace', { fresh: '1' });
    slow.resolve(new Response('', { status: 429, headers: { 'Retry-After': '60' } }));
    const result = (await first).body as { packages: Card[]; warning?: string };
    expect(result.packages.map(p => p.name)).toContain('zz-plugin-a');
    expect(result.warning).toMatch(/过期/);
    await get('/api/marketplace', { fresh: '1' });
    expect(pluginCalls).toBe(2);
  });

  it.each([
    ['12', 13_000],
    [new Date(60_000).toUTCString(), 60_000],
    [undefined, 31_000],
    ['', 31_000],
    ['invalid', 31_000],
  ] as const)('Retry-After 为 %s 时无快照的刷新到期才重新查询', async (header, until) => {
    const time = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const { get } = mount(installSource);
    const refresh = () => get('/api/marketplace', { kind: 'plugin', fresh: '1' });
    const headers = header === undefined ? undefined : { 'Retry-After': header };
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 429, headers }));
    await refresh();
    time.mockReturnValue(until - 1);
    expect((await refresh()).body).toMatchObject({ total: 0 });
    time.mockReturnValue(until);
    expect((await refresh()).body).toMatchObject({ total: SEARCH_HITS.length });
  });
});

it('更新预览在等待安装源时断线，随后不发版本查询', async () => {
  const source = deferred<string>();
  const { get } = mount({ ...installSource, registry: () => source.promise });
  const connection = new EventEmitter();
  const preview = get('/api/marketplace/updates', {}, connection);
  connection.emit('close');
  source.resolve(INSTALL);
  await preview;
  expect(requested).toEqual([]);
});

it.each([
  [{ invalid: true }],
  ['aalis-api'],
  [['aalis-api', 1]],
])('本地清单的关键词 %j 无效时忽略整组，保留其他组件', async keywords => {
  const name = 'zz-plugin-a';
  writeFileSync(
    join(project, 'node_modules', name, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', keywords }),
  );
  const { get } = mount(installSource, [name, '@zz/api-b']);
  expect((await systemOf(get)).packages.map(p => p.name)).toEqual(['@zz/api-b']);
  expect((await get('/api/marketplace/updates')).body).toMatchObject({ targets: [{ name: '@zz/api-b' }] });
  vi.mocked(fetch).mockRejectedValue(new Error('离线'));
  expect((await get('/api/marketplace')).body).toMatchObject({ packages: [{ name: '@zz/api-b' }] });
});

it('装着的系统组件与检索出的包同一条路取最新版：只取这一页的，取过的不再向安装源取，fresh=1 时重取并写回缓存；同时最多取 8 个，取不到的只缺这一行', async () => {
  const names = Array.from({ length: 12 }, (_, i) => `@zz/api-many-${i}`);
  const broken = names[11];
  writeFileSync(
    join(project, 'package.json'),
    JSON.stringify({ dependencies: Object.fromEntries(names.map(name => [name, '^0.1.0'])) }),
  );
  for (const name of names) {
    mkdirSync(join(project, 'node_modules', name), { recursive: true });
    writeFileSync(
      join(project, 'node_modules', name, 'package.json'),
      JSON.stringify({ name, version: '0.1.0', keywords: ['aalis', 'aalis-api'] }),
    );
  }
  let active = 0;
  let peak = 0;
  let beta = '0.3.0-beta.1';
  vi.mocked(fetch).mockImplementation(async input => {
    const url = String(input);
    requested.push(url);
    if (url.startsWith(`${SEARCH}/-/v1/search`)) {
      const hit = { package: { name: names[0], keywords: ['aalis-api'] } };
      return json({ objects: url.includes('aalis-api') ? [hit] : [] });
    }
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active--;
    if (url === `${INSTALL}/${broken}`) return new Response('busy', { status: 503 });
    return json({ 'dist-tags': { latest: '0.2.0' }, versions: { '0.2.0': {}, [beta]: {} } });
  });
  const { get } = mount(installSource);
  const fetched = () => requested.filter(url => url.startsWith(`${INSTALL}/`)).length;
  const latest = async (query: Record<string, string> = {}) => {
    const { packages } = await systemOf(get, { channel: 'beta', ...query });
    return Object.fromEntries(packages.map(p => [p.name, p.version]));
  };
  const expected = () => Object.fromEntries(names.map(name => [name, name === broken ? '' : beta]));
  await systemOf(get, { channel: 'beta', page: '1' });
  expect(fetched(), '只取这一页的').toBe(10);
  expect(await latest()).toEqual(expected());
  expect(fetched()).toBe(names.length);
  expect(peak).toBe(8);
  expect(await latest()).toEqual(expected());
  expect(fetched()).toBe(names.length);
  beta = '0.3.0-beta.2';
  expect(await latest({ fresh: '1' })).toEqual(expected());
  expect(fetched()).toBe(names.length * 2);
  expect(await latest()).toEqual(expected());
  expect(fetched()).toBe(names.length * 2);
});

describe('全量可更新清单', () => {
  it('按安装集枚举插件与系统组件，不依赖市场检索与分页', async () => {
    const { get } = mount(installSource, ['zz-plugin-a', '@zz/api-b']);
    const reply = await get('/api/marketplace/updates', { channel: 'stable', page: '2', q: 'nothing' });
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      targets: [
        { name: '@zz/api-b', from: '0.1.0', version: '0.2.0', category: 'api' },
        { name: 'zz-plugin-a', from: '1.0.0', version: '1.1.0', category: 'plugin' },
      ],
    });
    expect(requested.every(url => !url.includes('/-/v1/search'))).toBe(true);
  });

  it('内核包的类别是 core', async () => {
    const name = '@aalis/kernel';
    writeFileSync(join(project, 'package.json'), JSON.stringify({ dependencies: { [name]: '^0.24.0' } }));
    mkdirSync(join(project, 'node_modules', name), { recursive: true });
    writeFileSync(
      join(project, 'node_modules', name, 'package.json'),
      JSON.stringify({ name, version: '0.24.0', keywords: ['aalis', 'aalis-core'] }),
    );
    vi.mocked(fetch).mockImplementation(async input =>
      String(input) === `${INSTALL}/${name}`
        ? json({ 'dist-tags': { latest: '0.24.1' }, versions: { '0.24.1': { version: '0.24.1' } } })
        : new Response('not found', { status: 404 }),
    );
    expect((await mount(installSource).get('/api/marketplace/updates')).body).toEqual({
      targets: [{ name, from: '0.24.0', version: '0.24.1', category: 'core' }],
    });
  });

  it('十二个已装更新目标不受当前搜索与分页限制，并整批交给更新服务', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `zz-plugin-bulk-${String(i + 1).padStart(2, '0')}`);
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({
        dependencies: Object.fromEntries(names.map(name => [name, '^1.0.0'])),
      }),
    );
    for (const name of names) {
      mkdirSync(join(project, 'node_modules', name), { recursive: true });
      writeFileSync(
        join(project, 'node_modules', name, 'package.json'),
        JSON.stringify({
          name,
          version: '1.0.0',
          keywords: ['aalis-plugin'],
        }),
      );
    }
    vi.mocked(globalThis.fetch).mockImplementation(async input => {
      requested.push(String(input));
      const name = String(input).slice(`${INSTALL}/`.length);
      return names.includes(name)
        ? json({ 'dist-tags': { latest: '1.1.0' }, versions: { '1.1.0': { version: '1.1.0' } } })
        : new Response('not found', { status: 404 });
    });
    const update = vi.fn(async () => ({ ok: true, message: 'updated' }));
    const { get, post } = mount({ ...installSource, update } as never);
    const reply = await get('/api/marketplace/updates', {
      channel: 'stable',
      q: 'does-not-match',
      page: '2',
      kind: 'api',
      status: 'uninstalled',
    });
    expect(reply.status).toBe(200);
    const expected = names.map(name => ({ name, from: '1.0.0', version: '1.1.0', category: 'plugin' }));
    expect(reply.body).toEqual({ targets: expected });
    expect(requested).toHaveLength(12);
    const targets = expected.map(({ name, version }) => ({ name, version }));
    expect((await post('/api/marketplace/update', { targets })).status).toBe(200);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(targets);
  });

  it('无可更新目标返回空数组，非 registry 来源不会进入目标', async () => {
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({
        dependencies: {
          'zz-plugin-a': 'file:../plugin-a',
          '@zz/api-b': '^0.1.0',
        },
      }),
    );
    const reply = await mount(installSource).get('/api/marketplace/updates');
    expect(reply.body).toEqual({ targets: [{ name: '@zz/api-b', from: '0.1.0', version: '0.2.0', category: 'api' }] });
    expect(requested).not.toContain(`${INSTALL}/zz-plugin-a`);
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({ dependencies: { 'zz-plugin-a': 'file:../plugin-a' } }),
    );
    expect((await mount(installSource).get('/api/marketplace/updates')).body).toEqual({ targets: [] });
  });

  it('安装源上有可选版本但不比本地新时，不列入更新目标', async () => {
    const { get } = mount(installSource);
    vi.mocked(fetch).mockImplementation(async () => json({ versions: { '0.1.0': { version: '0.1.0' } } }));
    expect((await get('/api/marketplace/updates')).body).toEqual({ targets: [] });
  });

  it('当前渠道无可选版时跳过，beta 渠道可选时列入', async () => {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ dependencies: { 'zz-plugin-beta-only': '^1.0.0' } }));
    mkdirSync(join(project, 'node_modules', 'zz-plugin-beta-only'), { recursive: true });
    writeFileSync(
      join(project, 'node_modules', 'zz-plugin-beta-only', 'package.json'),
      JSON.stringify({
        name: 'zz-plugin-beta-only',
        version: '1.0.0',
        keywords: ['aalis-plugin'],
      }),
    );
    vi.mocked(globalThis.fetch).mockImplementation(async input =>
      String(input) === `${INSTALL}/zz-plugin-beta-only`
        ? json({ 'dist-tags': { beta: '1.1.0-beta.1' }, versions: { '1.1.0-beta.1': { version: '1.1.0-beta.1' } } })
        : new Response('not found', { status: 404 }),
    );
    const { get } = mount(installSource);
    expect((await get('/api/marketplace/updates')).body).toEqual({ targets: [] });
    expect((await get('/api/marketplace/updates', { channel: 'beta' })).body).toEqual({
      targets: [{ name: 'zz-plugin-beta-only', from: '1.0.0', version: '1.1.0-beta.1', category: 'plugin' }],
    });
  });

  it('更新预览拒绝损坏的依赖表或安装源元数据，市场列表仍显示有效的依赖声明', async () => {
    const { get } = mount(installSource);
    const preview = (dependencies?: unknown) => {
      writeFileSync(join(project, 'package.json'), JSON.stringify({ dependencies }));
      return get('/api/marketplace/updates');
    };
    expect((await preview()).body).toEqual({ targets: [] });
    for (const bad of [null, []]) expect((await preview(bad)).status).toBe(503);
    const deps = { 'zz-plugin-a': '^1.0.0' };
    expect((await preview({ ...deps, other: null })).status).toBe(503);
    const list = await get('/api/marketplace', { q: 'zz-plugin-a' });
    expect(list.body).toMatchObject({ packages: [{ request: '^1.0.0' }] });
    vi.mocked(globalThis.fetch).mockImplementation(async () => json({ versions: null }));
    expect((await preview(deps)).status).toBe(502);
  });

  it('任一安装源版本不可判定时明确报错，不返回部分目标', async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async input =>
      String(input) === `${INSTALL}/@zz/api-b`
        ? new Response('unavailable', { status: 503 })
        : String(input) in PACKUMENTS
          ? json(PACKUMENTS[String(input)])
          : new Response('not found', { status: 404 }),
    );
    const reply = await mount(installSource).get('/api/marketplace/updates');
    expect(reply.status).toBe(502);
    expect(reply.body).toHaveProperty('error');
    expect(reply.body).not.toHaveProperty('targets');
  });

  /** 安装源上只有 docs 里的这几份（值是 Response 时原样回），别的地址回 404；检索源照常给 SEARCH_HITS */
  const serveDocs = (docs: Record<string, unknown>) =>
    vi.mocked(fetch).mockImplementation(async input => {
      const url = String(input);
      requested.push(url);
      if (url.startsWith(`${SEARCH}/-/v1/search`)) return json({ objects: SEARCH_HITS });
      if (!(url in docs)) return new Response('not found', { status: 404 });
      const doc = docs[url];
      return doc instanceof Response ? doc : json(doc);
    });

  it('安装源上没有 latest 标签（/{包}/latest 回 404）：默认档的卡片、系统组件与版本表照同一判据从整份包文档选，与更新全部给同一版', async () => {
    serveDocs({
      [`${INSTALL}/zz-plugin-a`]: {
        'dist-tags': { beta: '1.3.0-beta.1' },
        versions: { '1.0.0': {}, '1.2.0': {}, '1.3.0-beta.1': {} },
      },
      [`${INSTALL}/@zz/api-b`]: { 'dist-tags': {}, versions: { '0.1.0': {}, '0.3.0': {} } },
    });
    const { get } = mount(installSource);
    const { packages } = (await get('/api/marketplace', { channel: 'stable' })).body as { packages: Card[] };
    expect(packages.find(card => card.name === 'zz-plugin-a')).toMatchObject({ version: '1.2.0', updatable: true });
    expect((await systemOf(get)).packages).toMatchObject([{ name: '@zz/api-b', version: '0.3.0', updatable: true }]);
    const { versions } = (await get('/api/marketplace/versions', { name: 'zz-plugin-a', channel: 'stable' })).body as {
      versions: Array<{ version: string }>;
    };
    expect(versions[0].version).toBe('1.2.0');
    expect((await get('/api/marketplace/updates', { channel: 'stable' })).body).toEqual({
      targets: [
        { name: '@zz/api-b', from: '0.1.0', version: '0.3.0', category: 'api' },
        { name: 'zz-plugin-a', from: '1.0.0', version: '1.2.0', category: 'plugin' },
      ],
    });
  });

  it('/{包}/latest 回 404 以外的错误码时照旧算查不到：不读整份包文档，卡片不给最新版', async () => {
    serveDocs({
      [`${INSTALL}/zz-plugin-a/latest`]: new Response('unavailable', { status: 503 }),
      [`${INSTALL}/zz-plugin-a`]: { 'dist-tags': { latest: '1.2.0' }, versions: { '1.2.0': {} } },
    });
    const { get } = mount(installSource);
    const { packages } = (await get('/api/marketplace', { channel: 'stable' })).body as { packages: Card[] };
    expect(packages.find(card => card.name === 'zz-plugin-a')).toMatchObject({ version: '', updatable: false });
    expect(requested).toContain(`${INSTALL}/zz-plugin-a/latest`);
    expect(requested).not.toContain(`${INSTALL}/zz-plugin-a`);
  });

  it.each([
    ['stable', '0.4.0-alpha.1'],
    ['beta', '0.3.0-rc.1'],
    ['prerelease', '0.5.0-alpha.1'],
  ])('系统组件的最新版与可更新照所给的档（%s）选，与这一档的更新全部给同一版，按这一档提交的更新通过核对', async (channel, expected) => {
    serveDocs({
      [`${INSTALL}/@zz/api-b/latest`]: { version: '0.4.0-alpha.1' },
      [`${INSTALL}/@zz/api-b`]: {
        'dist-tags': { latest: '0.4.0-alpha.1', rc: '0.3.0-rc.1' },
        versions: { '0.1.0': {}, '0.2.0': {}, '0.3.0-rc.1': {}, '0.4.0-alpha.1': {}, '0.5.0-alpha.1': {} },
      },
    });
    writeFileSync(join(project, 'package.json'), JSON.stringify({ dependencies: { '@zz/api-b': '^0.1.0' } }));
    const update = vi.fn(async () => ({ ok: true }));
    const { get, post } = mount({ ...installSource, update } as never);
    expect((await systemOf(get, { channel })).packages).toMatchObject([
      { name: '@zz/api-b', version: expected, updatable: true },
    ]);
    expect((await get('/api/marketplace/updates', { channel })).body).toEqual({
      targets: [{ name: '@zz/api-b', from: '0.1.0', version: expected, category: 'api' }],
    });
    const targets = [{ name: '@zz/api-b', version: expected }];
    expect((await post('/api/marketplace/update', { targets, channel })).status).toBe(200);
    expect(update).toHaveBeenCalledWith(targets);
  });
});

describe('市场的版本来源与安装源一致', () => {
  it('卸载时 removeConfig 为 null 或其他非布尔值，回 400 且不卸载', async () => {
    const uninstall = vi.fn(async () => ({ ok: true }));
    const { post } = mount({ ...installSource, uninstall } as never);
    for (const removeConfig of [null, 0, 'false']) {
      expect((await post('/api/marketplace/uninstall', { name: 'zz-plugin-a', removeConfig })).status).toBe(400);
    }
    expect(uninstall).not.toHaveBeenCalled();
  });

  it('安装源的选中版本为数组时，更新预览报错，卡片不显示可更新', async () => {
    const { get } = mount(installSource);
    vi.mocked(fetch).mockImplementation(async url =>
      json(String(url).startsWith(SEARCH) ? { objects: [SEARCH_HITS[0]] } : { versions: { '3.0.0': [] } }),
    );
    expect((await get('/api/marketplace/updates')).status).toBe(502);
    expect((await get('/api/marketplace', { channel: 'beta', kind: 'plugin' })).body).toMatchObject({
      packages: [{ name: 'zz-plugin-a', version: '', updatable: false }],
    });
  });

  it('安装和批量更新遇到损坏的版本表或版本清单都回 502，不调用包管理器', async () => {
    const install = vi.fn();
    const update = vi.fn();
    const { post } = mount({ ...installSource, install, update } as never);
    const target = { name: 'zz-plugin-c', version: '3.0.0' };
    const targets = [{ name: 'zz-plugin-a', version: '1.1.0' }, target];
    const unknown = { status: 502, body: { error: '无法查询 zz-plugin-c 的可用版本' } };
    for (const versions of [
      null,
      [],
      'bad',
      ...[null, 'bad', [], 1, false].map(value => ({ [target.version]: value })),
    ]) {
      vi.mocked(fetch).mockImplementation(async url =>
        json(String(url).endsWith(target.name) ? { versions } : PACKUMENTS[String(url)]),
      );
      expect(await post('/api/marketplace/install', { ...target, channel: 'stable' })).toEqual(unknown);
      expect(await post('/api/marketplace/update', { targets, channel: 'stable' })).toEqual(unknown);
    }
    expect(install).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('beta 渠道拒绝提交首个标识符为 beta-canary 的更新', async () => {
    const update = vi.fn();
    const { post } = mount({ ...installSource, update } as never);
    const version = '2.0.0-beta-canary.1';
    vi.mocked(fetch).mockResolvedValueOnce(json({ versions: { [version]: {} } }));
    const targets = [{ name: 'zz-plugin-c', version }];
    expect((await post('/api/marketplace/update', { targets, channel: 'beta' })).status).toBe(409);
    expect(update).not.toHaveBeenCalled();
  });

  it('beta 渠道精确选版，允许历史 beta 并拒绝跨渠道版本', async () => {
    const install = vi.fn(async () => ({ ok: true }));
    const { get, post } = mount({ ...installSource, install } as never);
    const name = 'zz-plugin-c';
    const { packages } = (await get('/api/marketplace', { channel: 'beta' })).body as { packages: Card[] };
    expect(packages.find(p => p.name === name)).toMatchObject({ version: '2.1.0-beta.10', provides: ['browser'] });
    expect((await post('/api/marketplace/install', { name, version: '2.1.0-beta.2', channel: 'beta' })).status).toBe(
      200,
    );
    expect((await post('/api/marketplace/install', { name, version: '2.1.0-beta.10', channel: 'stable' })).status).toBe(
      409,
    );
    expect((await post('/api/marketplace/install', { name, version: '2.1.0-beta.10', channel: 'beta' })).status).toBe(
      200,
    );
    expect(install).toHaveBeenCalledWith('zz-plugin-c@2.1.0-beta.10');
    const alpha = { name, version: '2.2.0-alpha.1' };
    expect((await post('/api/marketplace/install', { ...alpha, channel: 'beta' })).status).toBe(409);
    expect((await post('/api/marketplace/install', { ...alpha, channel: 'prerelease' })).status).toBe(200);
  });
  it('安装与更新：选定的版本用不了时回 409，说明走字典；版本号、渠道不合法时回 400，说明指向版本或渠道，不说成包名', async () => {
    const { get, post } = mount({
      ...installSource,
      install: vi.fn(async () => ({ ok: true })),
      update: vi.fn(async () => ({ ok: true })),
    } as never);
    const c = { name: 'zz-plugin-c' };
    expect(await post('/api/marketplace/install', { ...c, version: '2.2.0-alpha.1', channel: 'beta' })).toEqual({
      status: 409,
      body: { error: '所选版本在安装源上不存在、不属于所选渠道，或不比已装的版本新' },
    });
    expect(
      await post('/api/marketplace/update', { targets: [{ ...c, version: '2.1.0-beta.10' }], channel: 'stable' }),
    ).toEqual({ status: 409, body: { error: '所选的更新版本已不在这个渠道里' } });
    const versionInvalid = { status: 400, body: { error: 'version 必须是合法版本号' } };
    const channelInvalid = { status: 400, body: { error: 'channel 必须是 stable、beta 或 prerelease' } };
    expect(await post('/api/marketplace/install', { ...c, version: '../bad', channel: 'stable' })).toEqual(
      versionInvalid,
    );
    expect((await get('/api/marketplace/depgraph', { name: '' })).status).toBe(400);
    expect(await get('/api/marketplace/depgraph', { name: 'zz-plugin-c', version: '../bad' })).toEqual(versionInvalid);
    expect(await post('/api/marketplace/install', { ...c, version: '2.0.0' })).toEqual(channelInvalid);
    expect(await post('/api/marketplace/install', { ...c, version: '2.0.0', channel: 'nightly' })).toEqual(
      channelInvalid,
    );
    expect(
      await post('/api/marketplace/update', { targets: [{ ...c, version: '2.0.0' }], channel: 'nightly' }),
    ).toEqual(channelInvalid);
    // 包名不合法的照旧说包名
    expect(await post('/api/marketplace/install', { name: '../zz', version: '2.0.0', channel: 'stable' })).toEqual({
      status: 400,
      body: { error: 'name 必须是合法 npm 包名' },
    });
  });
  it('带渠道的更新：安装源上取不到包信息（非 2xx、连不上）回 502 写明哪个包，不说成版本不可用；版本真不在的照旧 409', async () => {
    const update = vi.fn(async () => ({ ok: true }));
    const { post } = mount({ ...installSource, update } as never);
    const targets = [{ name: 'zz-plugin-c', version: '2.1.0-beta.10' }];
    const unknown = { status: 502, body: { error: '无法查询 zz-plugin-c 的可用版本' } };
    const invalid = [{ name: '../zz', version: '1.0.0' }];
    expect((await post('/api/marketplace/update', { targets: invalid, channel: 'beta' })).status).toBe(502);
    expect(fetch).not.toHaveBeenCalled();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect(await post('/api/marketplace/update', { targets, channel: 'beta' })).toEqual(unknown);
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await post('/api/marketplace/update', { targets, channel: 'beta' })).toEqual(unknown);
    expect(update).not.toHaveBeenCalled();
    expect(
      await post('/api/marketplace/update', { targets: [{ name: 'zz-plugin-c', version: '2.1.9' }], channel: 'beta' }),
    ).toEqual({ status: 409, body: { error: '所选的更新版本已不在这个渠道里' } });
    expect(update).not.toHaveBeenCalled();
  });
  it('带版本的安装：安装源查不了（非 2xx、包管理查不出安装源、连不上）回 502 写明哪个包，不装；版本真不在的照旧 409', async () => {
    const install = vi.fn(async () => ({ ok: true }));
    const body = { name: 'zz-plugin-c', version: '2.1.0-beta.10', channel: 'beta' };
    const unknown = { status: 502, body: { error: '无法查询 zz-plugin-c 的可用版本' } };
    const { post } = mount({ ...installSource, install } as never);
    vi.mocked(globalThis.fetch).mockImplementation(async () => new Response('busy', { status: 503 }));
    expect(await post('/api/marketplace/install', body)).toEqual(unknown);
    vi.mocked(globalThis.fetch).mockImplementation(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await post('/api/marketplace/install', body)).toEqual(unknown);
    const noSource = mount({
      registry: async () => {
        throw new Error('npm config 读不出');
      },
      serviceDependents: () => [],
      install,
    } as never);
    expect(await noSource.post('/api/marketplace/install', body)).toEqual(unknown);
    expect(install).not.toHaveBeenCalled();

    vi.mocked(globalThis.fetch).mockImplementation(async input => json(PACKUMENTS[String(input)]));
    expect(await post('/api/marketplace/install', { ...body, version: '2.1.9' })).toEqual({
      status: 409,
      body: { error: '所选版本在安装源上不存在、不属于所选渠道，或不比已装的版本新' },
    });
    expect(install).not.toHaveBeenCalled();
  });
  it('带渠道的更新：向安装源取包信息最多同时 8 个', async () => {
    let active = 0;
    let peak = 0;
    vi.mocked(globalThis.fetch).mockImplementation(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return json({ versions: { '1.1.0': { version: '1.1.0' } } });
    });
    const update = vi.fn(async () => ({ ok: true }));
    const { post } = mount({ ...installSource, update } as never);
    const targets = Array.from({ length: 12 }, (_, i) => ({ name: `zz-plugin-many-${i}`, version: '1.1.0' }));
    expect((await post('/api/marketplace/update', { targets, channel: 'stable' })).status).toBe(200);
    expect(peak).toBeLessThanOrEqual(8);
    expect(update).toHaveBeenCalledWith(targets);
  });
  it('详情按含全部预发布档列出安装源上正式与 rc、beta、alpha 的版本，认不出的预发布号不列，并禁止已装包降级', async () => {
    const { get, post } = mount({ ...installSource, install: vi.fn(async () => ({ ok: true })) } as never);
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ versions: { '2.1.0-rc.1': {}, '2.2.0-next.1': {}, '2.0.0+build-beta': {} } }),
    );
    expect((await get('/api/marketplace/versions', { name: 'zz-plugin-c', channel: 'prerelease' })).body).toMatchObject(
      {
        versions: [
          { version: '2.1.0-rc.1', maturity: 'rc', upgradable: true },
          { version: '2.0.0+build-beta', maturity: 'stable', upgradable: true },
        ],
      },
    );
    const detail = (await get('/api/marketplace/versions', { name: 'zz-plugin-c', channel: 'prerelease' })).body as {
      versions: Array<{ version: string; maturity: string; upgradable: boolean }>;
    };
    expect(detail.versions).toEqual([
      { version: '2.2.0-alpha.1', maturity: 'alpha', upgradable: true },
      { version: '2.1.0-beta.10', maturity: 'beta', upgradable: true },
      { version: '2.1.0-beta.2', maturity: 'beta', upgradable: true },
      { version: '2.0.0', maturity: 'stable', upgradable: true },
    ]);
    expect(requested).toContain(`${INSTALL}/zz-plugin-c`);
    const installed = (await get('/api/marketplace/versions', { name: 'zz-plugin-a' })).body as {
      versions: Array<{ version: string; upgradable: boolean }>;
    };
    expect(installed.versions.find(row => row.version === '0.9.0')?.upgradable).toBe(false);
    expect(
      (await post('/api/marketplace/install', { name: 'zz-plugin-a', version: '0.9.0', channel: 'stable' })).status,
    ).toBe(409);
  });
  it('带作用域的包：版本列表与卡片、可更新预览向安装源取包信息用同一种写法，包名原样带斜杠', async () => {
    const { get } = mount(installSource);
    const detail = (await get('/api/marketplace/versions', { name: '@zz/api-b' })).body as {
      versions: Array<{ version: string }>;
    };
    expect(detail.versions.map(row => row.version)).toEqual(['0.2.0']);
    expect(requested).toEqual([`${INSTALL}/@zz/api-b`]);
  });
  it('版本列表：安装源回非 2xx 时按取不到处理，回带的 JSON 正文（如 404 的 `{ error }`）不当包信息读', async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async () => Response.json({ error: 'Not found' }, { status: 404 }));
    expect(await mount(installSource).get('/api/marketplace/versions', { name: 'zz-plugin-c' })).toEqual({
      status: 503,
      body: { error: '暂时无法读取安装源的版本信息' },
    });
  });
  it('只按所选版本返回发布日期、依赖区间与服务声明', async () => {
    const { get } = mount(installSource);
    const reply = await get('/api/marketplace/versions', { name: 'zz-plugin-c', version: '2.1.0-beta.10' });
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      version: '2.1.0-beta.10',
      publishedAt: '2026-12-07T08:00:00.000Z',
      dependencies: { '@aalis/core': '>=0.2.0 <1.0.0' },
      peerDependencies: { '@aalis/api-network': '>=0.2.0 <1.0.0' },
      optionalDependencies: { 'optional-lib': '^1.0.0' },
      service: { required: ['network'], optional: ['memory'], provides: ['browser'] },
    });
    expect((await get('/api/marketplace/versions', { name: 'zz-plugin-c', version: '9.9.9' })).status).toBe(404);
    expect((await get('/api/marketplace/versions', { name: 'zz-plugin-c', version: '../bad' })).status).toBe(400);
    expect((await get('/api/marketplace/versions', { name: 'zz-plugin-c', version: '../bad' })).body).toEqual({
      error: 'version 必须是合法版本号',
    });
    expect((await get('/api/marketplace/versions', { name: 'zz-plugin-c', version: '9.9.9' })).body).toEqual({
      error: '所选版本不存在',
    });
    const older = (await get('/api/marketplace/versions', { name: 'zz-plugin-c', version: '2.0.0' })).body as Record<
      string,
      unknown
    >;
    expect(older).toEqual({ version: '2.0.0', dependencies: {}, peerDependencies: {}, optionalDependencies: {} });
  });
  it('安装源不可用时给可读错误，不把故障说成包名无效', async () => {
    const { get } = mount({
      registry: async () => {
        throw new Error('registry down');
      },
      serviceDependents: () => [],
    });
    const reply = await get('/api/marketplace/versions', { name: 'zz-plugin-c', version: '2.0.0' });
    expect(reply.status).toBe(503);
    expect(reply.body).toEqual({ error: '暂时无法读取安装源的版本信息' });
  });
  it('精确版本的依赖区间不静默截断', async () => {
    const manifest = (
      PACKUMENTS[`${INSTALL}/zz-plugin-c`] as { versions: Record<string, { dependencies?: Record<string, string> }> }
    ).versions['2.0.0'];
    manifest.dependencies = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`dep-${i}`, '^1.0.0']));
    try {
      const { get } = mount(installSource);
      const reply = await get('/api/marketplace/versions', { name: 'zz-plugin-c', version: '2.0.0' });
      expect(Object.keys((reply.body as { dependencies: Record<string, string> }).dependencies)).toHaveLength(205);
    } finally {
      delete manifest.dependencies;
    }
  });
  it('卡片的最新版与可更新按安装源查，不用检索结果自带的版本号；每包只取一次 /{包}/latest', async () => {
    const { get } = mount(installSource);
    const reply = await get('/api/marketplace', { q: '' });
    const { packages, warning } = reply.body as { packages: Card[]; warning?: string };
    expect(warning).toBeUndefined();
    expect(packages.find(p => p.name === 'zz-plugin-a')).toMatchObject({ version: '1.1.0', updatable: true });
    expect(packages.find(p => p.name === 'zz-plugin-c')).toMatchObject({ version: '2.0.0', updatable: false });
    expect(packages.find(p => p.name === '../zz-escape')).toMatchObject({ version: '', updatable: false });
    expect(requested.filter(url => !url.includes('/-/v1/search')).sort()).toEqual([
      `${INSTALL}/@zz/api-b/latest`,
      `${INSTALL}/zz-plugin-a/latest`,
      `${INSTALL}/zz-plugin-c/latest`,
    ]);
  });

  it('提供的服务：没装的取安装源最新版声明的（不是字符串的项丢掉），已装的取本地那份', async () => {
    const { get } = mount(installSource);
    const { packages } = (await get('/api/marketplace', { q: '' })).body as { packages: Card[] };
    expect(packages.find(p => p.name === 'zz-plugin-c')?.provides).toEqual(['embedding']);
    expect(packages.find(p => p.name === 'zz-plugin-a')?.provides).toEqual(['zz-local']);
  });

  it('显示名：没装的取安装源最新版的，已装的取本地那份；搜索也匹配显示名，离线降级的列表同样带上', async () => {
    const { get } = mount(installSource, ['zz-plugin-a']);
    const shown = async (q: string) =>
      ((await get('/api/marketplace', { q })).body as { packages: Card[] }).packages.map(p => [p.name, p.displayName]);
    expect(await shown('')).toEqual([
      ['zz-plugin-a', '向量记忆'],
      ['zz-plugin-c', '网页工具'],
      ['../zz-escape', undefined],
      ['@zz/api-b', undefined],
    ]);
    expect(await shown('网页')).toEqual([['zz-plugin-c', '网页工具']]);
    vi.mocked(globalThis.fetch).mockImplementation(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await shown('向量')).toEqual([['zz-plugin-a', '向量记忆']]);
  });

  it('已装包没有显示名时，不按安装源的显示名命中', async () => {
    const { get } = mount(installSource, ['zz-plugin-c']);
    expect((await get('/api/marketplace', { q: '网页工具' })).body).toMatchObject({ packages: [], total: 0 });
  });

  it('实例清理期间按本地包筛选，卸掉的可安装，重载中的仍已装', async () => {
    const { app } = hostedApp();
    const release = deferred();
    const plugins = app.bind({ plugins: pluginsService }).plugins;
    const { get } = mount(installSource, [], plugins);
    try {
      for (const name of ['zz-plugin-a', 'zz-plugin-c']) {
        await app.plugins.register(
          definePlugin({
            name,
            uses: { lifecycle },
            apply({ lifecycle }) {
              lifecycle.use.onDispose(() => release.promise);
            },
          }),
        );
      }
      const reloading = app.plugins.reload('zz-plugin-a');
      const unloading = app.plugins.unload('zz-plugin-c');
      expect(plugins.use.getStatus().map(p => p.state)).toEqual(['deactivating', 'deactivating']);
      expect((await get('/api/marketplace', { kind: 'plugin', status: 'installed' })).body).toMatchObject({
        packages: [{ name: 'zz-plugin-a', installed: true }],
      });
      expect((await get('/api/marketplace', { status: 'available', q: 'zz-plugin-c' })).body).toMatchObject({
        packages: [{ name: 'zz-plugin-c', installed: false }],
      });
      release.resolve();
      await Promise.all([reloading, unloading]);
    } finally {
      release.resolve();
      await app.stop();
    }
  });

  const dependencySample = {
    dependencies: { '@aalis/a': '*' },
    peerDependencies: { '@aalis/b': '*' },
    optionalDependencies: { '@aalis/a': '*', '@aalis/c': '*' },
  };
  const expectedChildren = [{ name: '@aalis/a' }, { name: '@aalis/b' }, { name: '@aalis/c' }];

  it('扫描到但未登记实例的包在依赖树和汇总里都列出本地声明的服务', async () => {
    const name = 'zz-plugin-a';
    const { get } = mount(installSource, [name]);
    const services = { provides: ['zz-local'], requires: [] };
    expect((await get('/api/marketplace/depgraph', { name })).body).toMatchObject({
      upstream: { present: true, services },
      downstream: { services },
      services: { provides: ['zz-local'], required: [] },
    });
    expect(requested).toEqual([]);
  });

  it('扫描外的根包从上层安装集读三类依赖与服务，指定版本才查安装源', async () => {
    const appDir = join(project, 'app');
    mkdirSync(appDir);
    const name = 'zz-plugin-remote';
    const dir = join(project, 'node_modules', name);
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name,
        ...dependencySample,
        aalis: { service: { required: ['local'], provides: ['here'] } },
      }),
    );
    const { get } = mount(installSource, [], undefined, undefined, appDir);
    const services = { requires: ['local'], provides: ['here'] };
    expect((await get('/api/marketplace/depgraph', { name })).body).toMatchObject({
      upstream: { present: true, services, children: expectedChildren },
      downstream: { services },
      services: { required: [{ service: 'local' }], provides: ['here'] },
    });
    expect(requested).toEqual([]);
    expect((await get('/api/marketplace/depgraph', { name, version: '3.0.0' })).body).toMatchObject({
      upstream: { present: true, children: [{ name: '@aalis/zz-dep' }] },
      services: { required: [], provides: ['zz-svc'] },
    });
  });

  it('版本列表与依赖图都认上层安装的包和扫描到的包，下游只按扫描结果展开', async () => {
    const appDir = join(project, 'app');
    mkdirSync(appDir);
    const dep = { name: '@aalis/local-dep', version: '1.0.0', dependencies: { 'zz-plugin-a': '*' } };
    const dir = join(project, 'node_modules', dep.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify(dep));
    const { get } = mount(installSource, ['zz-plugin-a', 'zz-plugin-c'], undefined, undefined, appDir);
    const name = '@zz/api-b';
    expect((await get('/api/marketplace/versions', { name })).body).toMatchObject({ installed: '0.1.0' });
    const lookups = vi.mocked(realpathSync).mockClear();
    expect((await get('/api/marketplace/depgraph', { name })).body).toMatchObject({
      upstream: { name, present: true },
      downstream: { name, present: true },
    });
    const manifest = join(project, 'node_modules', name, 'package.json');
    expect(lookups.mock.calls.filter(([path]) => path === manifest)).toHaveLength(1);
    expect((await get('/api/marketplace/depgraph', { name: 'zz-plugin-a' })).body).toMatchObject({
      upstream: { children: [{ name: dep.name, present: true }] },
    });
    expect((await get('/api/marketplace/depgraph', { name: dep.name })).body).toMatchObject({
      upstream: { name: dep.name, present: true, children: [{ name: 'zz-plugin-a' }] },
      downstream: { name: dep.name, present: true, children: [{ name: 'zz-plugin-a', present: true, children: [] }] },
    });
    const empty = (await get('/api/marketplace/depgraph', { name: 'zz-plugin-c' })).body;
    expect(empty).toMatchObject({ downstream: { present: true } });
    expect(JSON.parse(JSON.stringify(empty))).not.toHaveProperty('downstream.services');
    expect(lookups).not.toHaveBeenCalledWith(join(appDir, 'node_modules', 'zz-plugin-c', 'package.json'));
  });

  it('远端清单展开的未装包在上下游和循环引用处都标为未安装', async () => {
    const name = 'example-remote';
    const version = '3.0.0';
    const { get } = mount(installSource, ['zz-plugin-a']);
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ versions: { [version]: { dependencies: { [name]: '*', 'zz-plugin-a': '*' } } } }),
    );
    expect((await get('/api/marketplace/depgraph', { name, version })).body).toMatchObject({
      upstream: {
        present: false,
        children: [
          { name, present: false },
          { name: 'zz-plugin-a', present: true, services: { provides: ['zz-local'], requires: [] } },
        ],
      },
      downstream: { present: false },
    });
  });

  it('指定版本的依赖图合并普通、同伴与可选依赖，按包名去重', async () => {
    const { get } = mount(installSource);
    const version = '3.0.0';
    vi.mocked(fetch).mockResolvedValueOnce(json({ versions: { [version]: dependencySample } }));
    expect((await get('/api/marketplace/depgraph', { name: 'example', version })).body).toMatchObject({
      upstream: { children: expectedChildren },
    });
  });

  it('已加载的包按指定版本显示两棵树的根服务和汇总，清单没有服务时不借用已装版', async () => {
    const name = 'zz-plugin-a';
    const status = [name, '@aalis/extra', '@aalis/local-dep'].map(id => ({
      name: id,
      instanceId: id,
      state: 'active',
      uses: [{ kind: 'required', service: 'local' }],
    }));
    const { get } = mount(installSource, [name], fixedRef({ getStatus: () => status } as never));
    const version = '3.0.0';
    const graph = () => get('/api/marketplace/depgraph', { name, version });
    expect((await get('/api/marketplace/depgraph', { name })).body).toMatchObject({
      upstream: { children: [{ name: '@aalis/local-dep', services: { provides: [] } }] },
      services: { required: [{ service: 'local' }], provides: ['zz-local'] },
    });
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        versions: {
          [version]: {
            dependencies: { '@aalis/extra': '*' },
            aalis: { service: { required: ['next'], provides: ['new'] } },
          },
        },
      }),
    );
    const services = { requires: ['next'], provides: ['new'] };
    expect((await graph()).body).toMatchObject({
      upstream: { services, children: [{ name: '@aalis/extra', services: { provides: [], requires: ['local'] } }] },
      downstream: { services },
      services: { required: [{ service: 'next' }], provides: ['new'] },
    });
    vi.mocked(fetch).mockResolvedValueOnce(json({ versions: { [version]: { aalis: { service: {} } } } }));
    const empty = { provides: [], requires: [] };
    expect((await graph()).body).toMatchObject({ upstream: { services: empty }, downstream: { services: empty } });
    for (const response of [json({ versions: { [version]: {} } }), new Response(null, { status: 503 })]) {
      vi.mocked(fetch).mockResolvedValueOnce(response);
      const body = JSON.parse(JSON.stringify((await graph()).body));
      expect(body).toMatchObject({ services: { required: [], provides: [] }, upstream: { children: [] } });
      expect(body).not.toHaveProperty('upstream.services');
      expect(body).not.toHaveProperty('downstream.services');
    }
  });

  it('系统组件的 latest 与依赖图里未安装包的 packument 同样向安装源查', async () => {
    const { get } = mount(installSource);
    for (const name of ['zz-unavailable', 'zz-plugin-remote']) {
      expect((await get('/api/marketplace/depgraph', { name, version: '1.0.0' })).body).toMatchObject({
        upstream: { present: false, children: [] },
      });
    }
    const system = await systemOf(get);
    expect(system.warning).toBeUndefined();
    expect(system.packages.find(p => p.name === '@zz/api-b')).toMatchObject({ version: '0.2.0', updatable: true });

    const graph = (await get('/api/marketplace/depgraph', { name: 'zz-plugin-remote' })).body as {
      upstream: { children: Array<{ name: string }> };
      services: { provides: string[] };
    };
    expect(graph.upstream.children.map(c => c.name)).toEqual(['@aalis/zz-dep']);
    expect(graph.services.provides).toEqual(['zz-svc']);
    expect(requested).toContain(`${INSTALL}/zz-plugin-remote`);
  });

  it('依赖图里本地已有的包：不带版本时只按本地图、不向安装源取；带版本时取安装源上那一版的直接依赖', async () => {
    const { get } = mount(installSource, ['zz-plugin-c']);
    type Graph = { upstream: { children: Array<{ name: string }> } };
    const local = (await get('/api/marketplace/depgraph', { name: 'zz-plugin-c' })).body as Graph;
    expect(local.upstream.children).toEqual([]);
    expect(requested).toEqual([]);

    const pinned = (await get('/api/marketplace/depgraph', { name: 'zz-plugin-c', version: '2.1.0-beta.10' }))
      .body as Graph;
    expect(pinned.upstream.children.map(c => c.name).sort()).toEqual(['@aalis/api-network', '@aalis/core']);
    expect(requested).toEqual([`${INSTALL}/zz-plugin-c`]);
  });

  it('检索源上也有的系统组件只列一次、排在检索结果里，没有的接在后面，内核与工具链在前；同样按发布来源与安装状态筛', async () => {
    const own = ['@zz/util-own', '@zz/runtime-own', '@aalis/core'];
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({ dependencies: Object.fromEntries([...own, '@zz/api-b'].map(name => [name, '^0.1.0'])) }),
    );
    for (const [i, name] of own.entries()) {
      mkdirSync(join(project, 'node_modules', name), { recursive: true });
      writeFileSync(
        join(project, 'node_modules', name, 'package.json'),
        JSON.stringify({ name, version: '0.1.0', keywords: [['aalis-util'], ['aalis-runtime'], ['aalis-core']][i] }),
      );
    }
    vi.mocked(fetch).mockImplementation(async input =>
      String(input).includes('keywords%3Aaalis-api')
        ? json({ objects: [{ package: { name: '@zz/api-b', keywords: ['aalis-api'] } }] })
        : json({ objects: [] }),
    );
    const { get } = mount(installSource, []);
    const names = async (query: Record<string, string> = {}) =>
      (await systemOf(get, query)).packages.map(({ name, category }) => [name, category]);
    expect(await names()).toEqual([
      ['@zz/api-b', 'api'],
      ['@aalis/core', 'core'],
      ['@zz/runtime-own', 'runtime'],
      ['@zz/util-own', 'util'],
    ]);
    expect(await names({ publisher: 'official' })).toEqual([['@aalis/core', 'core']]);
    expect(await names({ status: 'available' })).toEqual([]);
    expect(await names({ q: 'util-own' })).toEqual([['@zz/util-own', 'util']]);
  });

  it('系统组件一类列出未导出清单的已装包，工作区依赖即使有新版也不可更新', async () => {
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({ dependencies: { '@zz/api-b': 'workspace:^', '@zz/api-sealed': '^0.3.0' } }),
    );
    mkdirSync(join(project, 'node_modules', '@zz', 'api-sealed'), { recursive: true });
    writeFileSync(
      join(project, 'node_modules', '@zz', 'api-sealed', 'package.json'),
      JSON.stringify({
        name: '@zz/api-sealed',
        version: '0.3.0',
        keywords: ['aalis', 'aalis-api'],
        exports: { '.': './index.js' },
      }),
    );
    const { get } = mount(installSource);
    const { packages } = await systemOf(get);
    expect(packages.map(p => p.name)).toEqual(['@zz/api-b', '@zz/api-sealed']);
    expect(packages[0]).toMatchObject({ origin: 'workspace', version: '0.2.0', updatable: false });
  });

  it('系统组件一类不列安装集里找不到的包：只在本地扫描里的（工作区源码目录里的包）与根依赖声明了却没装的', async () => {
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({ dependencies: { '@zz/api-b': '^0.1.0', '@zz/api-missing': '^1.0.0' } }),
    );
    const { expressApp, invoke } = captureRoutes();
    registerMarketplaceRoutes(
      expressApp,
      {
        logger: silentLogger(),
        plugins: ref(),
        services: { inspect: () => [] },
        packageManager: ref<PackageManagerService>(),
        appDir: project,
        network,
      },
      SEARCH,
      () => new Map([['@zz/api-src', { version: '0.1.0', keywords: ['aalis', 'aalis-api'], provides: [], deps: [] }]]),
      () => {},
    );
    const { packages } = (await invoke('GET /api/marketplace', { query: { kind: 'system' } })).body as {
      packages: Card[];
    };
    expect(packages.map(p => p.name)).toEqual(['@zz/api-b']);
  });

  it('依赖图里已加载的插件：提供的服务取本地包清单声明的，要用的服务取它的 required', async () => {
    const status = [
      {
        name: 'zz-plugin-a',
        instanceId: 'zz-plugin-a',
        state: 'disabled',
        uses: [
          { service: 'zz-db', kind: 'required' },
          { service: 'zz-eye', kind: 'optional' },
        ],
      },
    ];
    const { get } = mount(installSource, ['zz-plugin-a'], fixedRef({ getStatus: () => status } as never));
    const graph = (await get('/api/marketplace/depgraph', { name: 'zz-plugin-a' })).body as {
      upstream: { services?: { provides: string[]; requires: string[] } };
      services: { required: Array<{ service: string; providedBy: unknown }>; provides: string[] };
    };
    expect(graph.upstream.services).toEqual({ provides: ['zz-local'], requires: ['zz-db'] });
    expect(graph.services).toEqual({ required: [{ service: 'zz-db', providedBy: null }], provides: ['zz-local'] });
  });

  it.each([
    ['zz-plugin-remote', []],
    ['zz-plugin-a', ['zz-local']],
  ] as const)('扫描外的已加载插件 %s 取运行时所需服务和本地声明的提供服务', async (name, provides) => {
    const status = [{ name, instanceId: name, state: 'active', uses: [{ kind: 'required', service: 'local' }] }];
    const { get } = mount(installSource, [], fixedRef({ getStatus: () => status } as never));
    expect((await get('/api/marketplace/depgraph', { name })).body).toMatchObject({
      services: { required: [{ service: 'local' }], provides },
    });
  });

  it('依赖图里要用的服务由谁提供按选中那一条的登记方认：插件登记的写它的实例 id，宿主的根登记的写「宿主」', async () => {
    const status = [
      {
        name: 'zz-plugin-a',
        instanceId: 'zz-plugin-a',
        state: 'active',
        uses: [
          { service: 'zz-model', kind: 'required' },
          { service: 'zz-store', kind: 'required' },
        ],
      },
      { name: 'zz-models', instanceId: 'zz-models', state: 'active', uses: [] },
      { name: 'zz-other', instanceId: 'zz-other', state: 'active', uses: [] },
    ];
    const entry = (contextId: string, seat: string, selected: boolean): ServiceInfo => ({
      contextId,
      seat,
      priority: 0,
      exclusive: false,
      selected,
    });
    // 一个插件每个模型登记一条，条目 id 是「实例/模型」；宿主的根用自己的条目 id 登记
    const registered: Record<string, ServiceInfo[]> = {
      'zz-model': [entry('zz-models/large', 'zz-models', true), entry('zz-other/small', 'zz-other', false)],
      'zz-store': [entry('zz-store-entry', '', true)],
    };
    const { get } = mount(
      installSource,
      ['zz-plugin-a'],
      fixedRef({ getStatus: () => status } as never),
      name => registered[name] ?? [],
    );
    const graph = (await get('/api/marketplace/depgraph', { name: 'zz-plugin-a' })).body as {
      services: { required: Array<{ service: string; providedBy: unknown }> };
    };
    expect(graph.services.required).toEqual([
      { service: 'zz-model', providedBy: 'zz-models' },
      { service: 'zz-store', providedBy: '宿主' },
    ]);
  });

  it('依赖图里被拿下、条目还没撤回的提供者不点名：写在运行的那一家，没有就是没人提供', async () => {
    const using = (service: string) => ({
      name: 'zz-plugin-a',
      instanceId: 'zz-plugin-a',
      state: 'active',
      uses: [{ key: 'model', service, kind: 'required' }],
    });
    const entry = (seat: string, selected: boolean): ServiceInfo => ({
      contextId: seat,
      seat,
      priority: 0,
      exclusive: false,
      selected,
    });
    // 选中的那一家已停用（状态当场写成目标），它的条目要到关到撤回那一步才消失
    const status = [
      using('zz-model'),
      { name: 'zz-models', instanceId: 'zz-models', state: 'disabled', uses: [] },
      { name: 'zz-other', instanceId: 'zz-other', state: 'active', uses: [] },
    ];
    const required = async (registered: ServiceInfo[]) => {
      const { get } = mount(
        installSource,
        ['zz-plugin-a'],
        fixedRef({ getStatus: () => status } as never),
        () => registered,
      );
      const graph = (await get('/api/marketplace/depgraph', { name: 'zz-plugin-a' })).body as {
        services: { required: Array<{ service: string; providedBy: unknown }> };
      };
      return graph.services.required;
    };
    expect(await required([entry('zz-models', true), entry('zz-other', false)])).toEqual([
      { service: 'zz-model', providedBy: 'zz-other' },
    ]);
    expect(await required([entry('zz-models', true)])).toEqual([{ service: 'zz-model', providedBy: null }]);
  });

  it('依赖图里没装的包：向安装源取清单期间才上线的提供者照样点名（插件状态与服务登记读在同一刻）', async () => {
    const status = [{ name: 'zz-models', instanceId: 'zz-models', state: 'disabled', uses: [] }];
    let registered: ServiceInfo[] = [];
    vi.mocked(globalThis.fetch).mockImplementationOnce(async () => {
      status[0]!.state = 'active';
      registered = [{ contextId: 'zz-models', seat: 'zz-models', priority: 0, exclusive: false, selected: true }];
      return json({
        'dist-tags': { latest: '1.0.0' },
        versions: { '1.0.0': { aalis: { service: { required: ['zz-model'] } } } },
      });
    });
    const { get } = mount(
      installSource,
      [],
      fixedRef({ getStatus: () => status.map(entry => ({ ...entry })) } as never),
      () => registered,
    );
    const graph = (await get('/api/marketplace/depgraph', { name: 'zz-remote' })).body as {
      services: { required: Array<{ service: string; providedBy: unknown }> };
    };
    expect(graph.services.required).toEqual([{ service: 'zz-model', providedBy: 'zz-models' }]);
  });

  it('检索结果按搜索词在包名、描述、关键词与提供的服务上本地过滤', async () => {
    const { get } = mount(installSource);
    const names = async (q: string) =>
      ((await get('/api/marketplace', { q })).body as { packages: Card[] }).packages.map(p => p.name);
    expect(await names('vector')).toEqual(['zz-plugin-a']);
    expect(await names('embedding'), '按服务名搜得到提供者').toEqual(['zz-plugin-c']);
    expect(await names('zz-local')).toEqual(['zz-plugin-a']);
  });

  it('检索源不可达时内核与工具链照样向安装源查最新版、可更新，别的已装包只列本地版本', async () => {
    const name = '@aalis/core';
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({ dependencies: { [name]: '^0.1.0', '@zz/api-b': '^0.1.0' } }),
    );
    mkdirSync(join(project, 'node_modules', name), { recursive: true });
    writeFileSync(
      join(project, 'node_modules', name, 'package.json'),
      JSON.stringify({ name, version: '0.1.0', keywords: ['aalis-core'] }),
    );
    vi.mocked(fetch).mockImplementation(async input => {
      if (String(input) === `${INSTALL}/${name}/latest`) return json({ name, version: '0.3.0' });
      throw new Error('连不上');
    });
    const { packages, warning } = await systemOf(mount(installSource).get);
    expect(warning).toContain('连不上');
    expect(packages).toMatchObject([
      { name, version: '0.3.0', resolved: '0.1.0', updatable: true },
      { name: '@zz/api-b', version: '0.1.0', updatable: false },
    ]);
  });

  it('检索源不可达：降级为本地已装列表，同样按搜索词（含提供的服务）过滤，服务取本地 package.json', async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async () => {
      throw new TypeError('fetch failed');
    });
    const { get } = mount(installSource, ['zz-plugin-a', '@zz/api-b']);
    const { packages, warning } = (await get('/api/marketplace', { q: 'plugin-a' })).body as {
      packages: Card[];
      warning?: string;
    };
    expect(warning).toBe('无法连接 npm 仓库（fetch failed），暂时只能管理本地已装插件');
    expect(packages.map(p => p.name)).toEqual(['zz-plugin-a']);
    expect(packages[0].provides).toEqual(['zz-local']);
    const byService = (await get('/api/marketplace', { q: 'zz-local' })).body as { packages: Card[] };
    expect(byService.packages.map(p => p.name)).toEqual(['zz-plugin-a']);
  });

  it('安装源查不到：不给最新版与可更新，响应带 warning 说明，并记一条告警', async () => {
    const fixed = vi.spyOn(network, 'fetchFixed');
    const { get, warns } = mount({
      registry: async () => {
        throw new Error('npm: command not found');
      },
      serviceDependents: () => [],
    });
    const market = (await get('/api/marketplace', { q: '' })).body as { packages: Card[]; warning?: string };
    expect(market.warning).toBe('无法确定安装源（npm: command not found），暂不显示最新版本与可更新');
    expect(market.packages.find(p => p.name === 'zz-plugin-a')).toMatchObject({ version: '', updatable: false });
    expect(
      fixed.mock.calls.filter(([url]) => !String(url).includes('/-/v1/search')),
      '查不到安装源就不查版本',
    ).toEqual([]);
    expect(warns.some(w => w.includes('npm: command not found'))).toBe(true);
  });

  it('package-manager 缺席（装卸更新都不可用）：最新版退回检索源查，只作展示', async () => {
    const { get } = mount(undefined);
    expect((await get('/api/marketplace/updates')).status).toBe(503);
    const { packages, warning } = (await get('/api/marketplace', { q: '' })).body as {
      packages: Card[];
      warning?: string;
    };
    expect(warning).toBeUndefined();
    expect(packages.find(p => p.name === 'zz-plugin-a')?.version).toBe('9.9.9');
    expect(requested).toContain(`${SEARCH}/zz-plugin-a/latest`);
  });
});
