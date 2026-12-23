import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Network } from '../../packages/api-network/src/index.js';
import type { PackageManagerService } from '../../packages/api-package-manager/src/index.js';
import type { LocalScanEntry } from '../../packages/plugin-webui-server/src/client-discovery.js';
import { registerMarketplaceRoutes } from '../../packages/plugin-webui-server/src/routes/marketplace.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { boundNetwork } from '../helpers/bound-network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 市场的说明（GET /api/marketplace/readme）：不给版本、或给的就是本机已装的那一版时读本机包目录里的，不联网；别的版本从安装源的压缩包里
// 边下边解，读到包根目录的 README 就断开。压缩包不可信：下载量、解开后的量都有上限，坏的 gzip 与 tar、断在半途、不来数据都报错收场。
// 安装源与另一处来源是 127.0.0.1 随机端口上的替身，请求经真的网络服务：缺省的出口策略拒绝私网地址，所以按不可信网址取的连不到
// 另一处来源，除非把它列进不判地址的主机。
// ════════════════════════════════════════════════════════════

const KIB = 1024;
const MIB = 1024 * KIB;
const DAMAGED = '这个包的压缩包已损坏，读不出说明';

interface EntryOptions {
  /** tar 的类型标记：0 是普通文件 */
  type?: string;
  /** 头里写的长度，给文字时原样写；不给时照实写 */
  size?: number | string;
  /** 头里 345 起的一段：ustar 格式在这里放路径的前一段 */
  prefix?: string;
  /** 格式标记 */
  magic?: string;
  badChecksum?: boolean;
}

function entry(
  name: string,
  body: string | Buffer,
  { type = '0', size, prefix = '', magic = 'ustar\x0000', badChecksum }: EntryOptions = {},
) {
  const content = Buffer.from(body as string);
  const header = Buffer.alloc(512);
  const octal = (value: number, at: number, length: number) =>
    header.write(`${value.toString(8).padStart(length - 1, '0')}\0`, at);
  header.write(name, 0);
  octal(0o644, 100, 8);
  if (typeof size === 'string') header.write(size, 124);
  else octal(size ?? content.length, 124, 12);
  header.write('        ', 148);
  header.write(type, 156);
  header.write(magic, 257, 'latin1');
  header.write(prefix, 345);
  octal(
    header.reduce((sum, byte) => sum + byte, badChecksum ? 1 : 0),
    148,
    8,
  );
  return Buffer.concat([header, content, Buffer.alloc((512 - (content.length % 512)) % 512)]);
}
const tarOf = (entries: Buffer[]) => Buffer.concat([...entries, Buffer.alloc(1024)]);
const tarball = (...entries: Buffer[]) => gzipSync(tarOf(entries));
/** 切成几段、各自压缩再接起来的 */
const inMembers = (tar: Buffer, ...cuts: number[]) =>
  [0, ...cuts].map((from, i) => gzipSync(tar.subarray(from, cuts[i])));
const manifest = entry('package/package.json', '{}');

/** 起一个替身，交回地址与记下的请求；serve 换掉这一次的回应 */
async function stub(servers: Server[]) {
  const stand = { url: '', requested: [] as string[], serve: ((_, res) => res.end()) as RequestListener };
  const server = createServer((req, res) => {
    stand.requested.push(req.url ?? '');
    stand.serve(req, res);
  });
  servers.push(server);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  stand.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return stand;
}

const servers: Server[] = [];
/** 安装源 */
let source: Awaited<ReturnType<typeof stub>>;
/** 另一处来源：地址与安装源不同源 */
let elsewhere: Awaited<ReturnType<typeof stub>>;
/** 缺省的出口策略 */
let network: Network;
/** 出口策略不判 127.0.0.1 的地址 */
let trusting: Network;
const stops: Array<() => Promise<void>> = [];
let project: string;

beforeAll(async () => {
  source = await stub(servers);
  elsewhere = await stub(servers);
  const bound = [await boundNetwork(), await boundNetwork({ policy: { trustedHosts: ['127.0.0.1'] } })];
  [network, trusting] = bound.map(each => each.network);
  stops.push(...bound.map(each => each.stop));
});
afterAll(async () => {
  await Promise.all(stops.map(stop => stop()));
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});
beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'aalis-market-readme-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(project, { recursive: true, force: true });
});

/** 在项目根下写一个包目录，交回它的路径 */
function writePackage(path: string, version: string, files: Record<string, string>) {
  const dir = join(project, path);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'zz-plugin-a', version }));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

/** 安装源上 zz-plugin-a 只有 2.0.0，包地址是 tarball；下载它时按 serve 回 */
function publish(serve: RequestListener | Buffer, tarballUrl = `${source.url}/zz-plugin-a/-/zz-plugin-a-2.0.0.tgz`) {
  source.requested = [];
  elsewhere.requested = [];
  const answer: RequestListener = typeof serve === 'function' ? serve : (_, res) => res.end(serve);
  source.serve = (req, res) => {
    if (req.url !== '/zz-plugin-a') return answer(req, res);
    res.setHeader('Content-Type', 'application/json');
    // 源自己写的 readme 字段不看
    res.end(
      JSON.stringify({
        readme: '清单里的',
        versions: { '2.0.0': { dist: { tarball: tarballUrl }, readme: '清单里的' } },
      }),
    );
  };
  elsewhere.serve = answer;
}

function mount(
  use: Pick<Network, 'fetchFixed' | 'fetchUntrusted'> = network,
  local: Map<string, LocalScanEntry> = new Map(),
  appDir: string | undefined = project,
) {
  const { expressApp, invoke } = captureRoutes();
  const registry = vi.fn(async () => source.url);
  registerMarketplaceRoutes(
    expressApp,
    {
      logger: silentLogger(),
      plugins: ref(),
      services: { inspect: () => [] },
      packageManager: fixedRef({ registry } as Partial<PackageManagerService> as PackageManagerService),
      appDir,
      network: use,
    },
    source.url,
    () => local,
    () => {},
  );
  const get = (query: Record<string, string>, connection?: EventEmitter) =>
    invoke('GET /api/marketplace/readme', { query }, connection);
  return { get, registry };
}

const REMOTE = { name: 'zz-plugin-a', version: '2.0.0' };

describe('本机这份', () => {
  it.each([
    ['不给版本', {}],
    ['给的就是已装的那一版', { version: '1.0.0' }],
  ])('%s：读安装集里这个包目录的 README，不联网', async (_name, query) => {
    writePackage('node_modules/zz-plugin-a', '1.0.0', { 'README.md': '# 本机的\n' });
    publish(tarball(entry('package/README.md', '源上的')));
    const { get, registry } = mount();
    expect(await get({ name: 'zz-plugin-a', ...query })).toEqual({ status: 200, body: { markdown: '# 本机的\n' } });
    expect(source.requested).toEqual([]);
    expect(registry).not.toHaveBeenCalled();
  });

  it('安装集里找不到的工作区包读扫描到的那个目录', async () => {
    const dir = writePackage('packages/plugin-a', '1.0.0', { 'README.md': '工作区的' });
    const scanned = new Map([['zz-plugin-a', { version: '1.0.0', provides: [], deps: [], dir }]]);
    expect((await mount(network, scanned).get({ name: 'zz-plugin-a' })).body).toEqual({ markdown: '工作区的' });
  });

  it('没有 README 时两样都没有；同名的目录与符号链接不算', async () => {
    const dir = writePackage('node_modules/zz-plugin-a', '1.0.0', { 'readme.txt': '别的' });
    mkdirSync(join(dir, 'README.md'));
    symlinkSync(join(dir, 'package.json'), join(dir, 'README'));
    expect(await mount().get({ name: 'zz-plugin-a' })).toEqual({ status: 200, body: {} });
  });

  it('文件名不分大小写；几个都有时先取 .md，再取 .markdown', async () => {
    const dir = writePackage('node_modules/zz-plugin-a', '1.0.0', { README: '没有后缀' });
    const { get } = mount();
    const text = async () => ((await get({ name: 'zz-plugin-a' })).body as { markdown: string }).markdown;
    expect(await text()).toBe('没有后缀');
    writeFileSync(join(dir, 'Readme.Markdown'), '长后缀');
    expect(await text()).toBe('长后缀');
    writeFileSync(join(dir, 'readme.MD'), '短后缀');
    expect(await text()).toBe('短后缀');
  });

  it('不给版本而本机没有这个包时回 404，不去源上找；宿主没有给安装集目录时也是', async () => {
    publish(tarball(entry('package/README.md', '源上的')));
    for (const appDir of [project, undefined]) {
      expect(await mount(network, new Map(), appDir).get({ name: 'zz-plugin-a' })).toEqual({
        status: 404,
        body: {
          error:
            'zz-plugin-a 不在安装目录里（如数据目录里她写的插件），这里读不到它的说明，请到它自己的文件夹里看 README',
        },
      });
    }
    expect(source.requested).toEqual([]);
  });

  it.each([
    ['../zz', undefined, 'name 必须是合法 npm 包名'],
    ['zz-plugin-a', 'latest', 'version 必须是合法版本号'],
  ])('包名 %s、版本 %s 不合法时回 400', async (name, version, error) => {
    expect(await mount().get({ name, ...(version && { version }) })).toEqual({ status: 400, body: { error } });
  });
});

describe('太长的只给开头一段', () => {
  const LIMIT = 256 * KIB;
  const line = `${'说明'.repeat(20)}\n`;
  const long = line.repeat(Math.ceil((LIMIT + 1) / Buffer.byteLength(line)));

  /** 本机的与源上的切法一样 */
  async function both(content: string, file = 'README.md') {
    writePackage('node_modules/zz-plugin-a', '1.0.0', { [file]: content });
    publish(tarball(entry(`package/${file}`, content)));
    const { get } = mount();
    const [local, remote] = [await get({ name: 'zz-plugin-a' }), await get(REMOTE)];
    expect(remote).toEqual(local);
    return local.body as { markdown: string; truncated?: true };
  }

  it('正好 256 KiB 的全给；多一个字节的切在整行上，带 truncated', async () => {
    const full = 'x'.repeat(LIMIT - 1);
    expect(await both(`${full}\n`)).toEqual({ markdown: `${full}\n` });
    const { markdown, truncated } = await both(long);
    expect(truncated).toBe(true);
    expect(long.startsWith(markdown)).toBe(true);
    expect(markdown.endsWith('\n')).toBe(true);
    expect(Buffer.byteLength(markdown)).toBeLessThanOrEqual(LIMIT);
    expect(Buffer.byteLength(markdown)).toBeGreaterThan(LIMIT - Buffer.byteLength(line));
  });

  it('开头这么长都没有换行的，切在整个字上', async () => {
    const { markdown, truncated } = await both(`xx${'说'.repeat(LIMIT / 3)}`);
    expect(truncated).toBe(true);
    expect(markdown).toMatch(/^xx说+$/);
    expect(Buffer.byteLength(markdown)).toBe(LIMIT - 2);
  });

  it('别的文件名的也一样切', async () => {
    expect(await both(`${'x'.repeat(LIMIT - 1)}\ny`, 'README')).toEqual({
      markdown: `${'x'.repeat(LIMIT - 1)}\n`,
      truncated: true,
    });
  });
});

describe('源上的别的版本', () => {
  it('从包地址下载解开，取包根目录的 README；本机装着的是另一版、版本清单里的 readme 字段都不用', async () => {
    writePackage('node_modules/zz-plugin-a', '1.0.0', { 'README.md': '本机的' });
    // 正好占满一块的文件后面没有补齐
    publish(tarball(manifest, entry('package/a.js', 'x'.repeat(512)), entry('package/README.md', '# 源上的')));
    expect(await mount().get(REMOTE)).toEqual({ status: 200, body: { markdown: '# 源上的' } });
    expect(source.requested).toEqual(['/zz-plugin-a', '/zz-plugin-a/-/zz-plugin-a-2.0.0.tgz']);
  });

  it('由几段 gzip 接成的压缩包照样读得出：README 不在第一段里、段的分界落在文件内容与头的中间', async () => {
    const tar = tarOf([manifest, entry('package/a.bin', randomBytes(100 * KIB)), entry('package/README.md', '# 说明')]);
    publish(Buffer.concat(inMembers(tar, 50 * KIB, tar.indexOf('package/README.md') + 5)));
    expect(await mount().get(REMOTE)).toEqual({ status: 200, body: { markdown: '# 说明' } });
  });

  it('没有 README 时两样都没有：深处的、包根目录外的、长路径切出来的同名文件与目录、链接都不算', async () => {
    publish(
      tarball(
        manifest,
        entry('README.md', '最外面'),
        entry('package/docs/README.md', '深处'),
        entry('docs/README.md', '长路径', { prefix: 'package/deep' }),
        entry('package/README.md', '', { type: '5' }),
        entry('package/README', '', { type: '2' }),
        entry('package/README.txt', '别的'),
      ),
    );
    expect(await mount().get(REMOTE)).toEqual({ status: 200, body: {} });
  });

  it('文件名不分大小写；几个都有时先取 .md，再取 .markdown，与先后无关', async () => {
    const [plain, long, short] = [
      entry('package/README', '没有后缀'),
      entry('package/Readme.Markdown', '长后缀'),
      entry('package/readme.MD', '短后缀'),
    ];
    const text = async (...entries: Buffer[]) => {
      publish(tarball(manifest, ...entries));
      return ((await mount().get(REMOTE)).body as { markdown: string }).markdown;
    };
    expect(await text(plain)).toBe('没有后缀');
    expect(await text(plain, long)).toBe('长后缀');
    expect(await text(long, plain)).toBe('长后缀');
    expect(await text(plain, long, short)).toBe('短后缀');
  });

  it('第一段路径不叫 package 的、长到分在前缀里的，照样认得出包根目录', async () => {
    publish(tarball(entry('README.md', '# 说明', { prefix: 'zz-repo-0123' })));
    expect((await mount().get(REMOTE)).body).toEqual({ markdown: '# 说明' });
  });

  it('别的 tar 格式也认：不是 ustar 的，前缀那一段放的是别的，不当路径；普通文件的类型标记是空字节的也算', async () => {
    publish(tarball(entry('package/README.md', '# 说明', { magic: 'ustar  \0', prefix: '14712345670' })));
    expect((await mount().get(REMOTE)).body).toEqual({ markdown: '# 说明' });
    publish(tarball(entry('package/README.md', '# 说明', { magic: '', type: '\0' })));
    expect((await mount().get(REMOTE)).body).toEqual({ markdown: '# 说明' });
  });

  it('README.md 比下载上限还大的，读到要给的开头就断开', async () => {
    publish((_, res) => {
      res.end(gzipSync(tarOf([entry('package/README.md', randomBytes(40 * MIB))]), { level: 0 }));
    });
    expect(await mount().get(REMOTE)).toMatchObject({ status: 200, body: { truncated: true } });
  });

  it('读到 README 就断开，后面的不下', async () => {
    const packed = tarball(entry('package/README.md', '# 说明'), entry('package/big.bin', randomBytes(MIB)));
    publish(packed);
    let sent = 0;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(packed.subarray(sent, sent + KIB));
        sent += KIB;
      },
      cancel,
    });
    const fetchFixed: Network['fetchFixed'] = async (url, init) =>
      String(url).endsWith('.tgz') ? new Response(body) : network.fetchFixed(url, init);
    const { get } = mount({ fetchFixed, fetchUntrusted: network.fetchUntrusted });
    expect((await get(REMOTE)).body).toEqual({ markdown: '# 说明' });
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
    expect(sent).toBeLessThan(packed.length);
  });

  it('源上没有这一版时回 404', async () => {
    publish(tarball());
    expect(await mount().get({ name: 'zz-plugin-a', version: '3.0.0' })).toEqual({
      status: 404,
      body: { error: '所选版本不存在' },
    });
  });

  it('查不到安装源、源上没有这个包、源回错误码、版本表没读到、源给的版本清单里没有包地址、下载包时源回错误码：各写明原因', async () => {
    const { get, registry } = mount();
    registry.mockRejectedValue(new Error('npm: command not found'));
    expect(await get(REMOTE)).toEqual({
      status: 503,
      body: { error: '无法确定安装源（npm: command not found）' },
    });
    const answer = (status: number) => {
      source.serve = (_, res) => {
        res.statusCode = status;
        res.end();
      };
      return mount().get(REMOTE);
    };
    expect(await answer(404)).toEqual({ status: 404, body: { error: '安装源上没有 zz-plugin-a' } });
    expect(await answer(401)).toEqual({ status: 503, body: { error: 'npm registry 返回 401' } });
    source.serve = (_, res) => res.destroy();
    expect(await mount().get(REMOTE)).toEqual({
      status: 503,
      body: { error: '没有读到安装源的版本信息（fetch failed）' },
    });
    source.serve = (_, res) => res.end(JSON.stringify({ versions: { '2.0.0': {} } }));
    expect(await mount().get(REMOTE)).toEqual({ status: 503, body: { error: 'undefined 不是网址。' } });
    publish((_, res) => {
      res.statusCode = 410;
      res.end();
    });
    expect(await mount().get(REMOTE)).toEqual({ status: 503, body: { error: 'npm registry 返回 410' } });
  });
});

describe('包地址在哪里', () => {
  const packed = tarball(entry('package/README.md', '# 说明'));

  it('与安装源同源的按连安装源的方式取，跟着它跳转到别处', async () => {
    publish((req, res) => {
      if (req.headers.host !== new URL(source.url).host) return res.end(packed);
      res.writeHead(302, { Location: `${elsewhere.url}/cdn.tgz` });
      res.end();
    });
    expect((await mount().get(REMOTE)).body).toEqual({ markdown: '# 说明' });
    expect(elsewhere.requested).toEqual(['/cdn.tgz']);
  });

  it('不同源的当不可信网址取：出口策略拒绝的地址连不到，放行的照取', async () => {
    publish(packed, `${elsewhere.url}/a.tgz`);
    const { status, body } = await mount().get(REMOTE);
    expect(status).toBe(503);
    expect((body as { error: string }).error).toContain('127.0.0.1');
    expect(elsewhere.requested).toEqual([]);
    expect((await mount(trusting).get(REMOTE)).body).toEqual({ markdown: '# 说明' });
    expect(elsewhere.requested).toEqual(['/a.tgz']);
  });
});

describe('坏的压缩包', () => {
  const readme = entry('package/README.md', '# 说明');
  const tar = tarOf([manifest, entry('package/a.bin', randomBytes(100 * KIB)), readme]);
  const whole = gzipSync(tar);

  it.each<[string, Buffer]>([
    ['不是 gzip', Buffer.from('<html>not a tarball</html>')],
    ['gzip 断在半途', whole.subarray(0, whole.length / 2)],
    ['几段 gzip 里后面的一段断在半途', Buffer.concat(inMembers(tar, 1000)).subarray(0, 50 * KIB)],
    ['gzip 里面坏了一段', Buffer.concat([whole.subarray(0, 200), Buffer.alloc(200), whole.subarray(400)])],
    ['解开后不是 tar', gzipSync('hello world '.repeat(100))],
    ['tar 头的校验和不对', tarball(entry('package/README.md', '# 说明', { badChecksum: true }))],
    ['声称的长度比实际的长', tarball(manifest, entry('package/a.js', 'x', { size: MIB }), readme)],
    ['声称的长度比实际的短', tarball(entry('package/a.js', 'x'.repeat(3000), { size: 100 }), readme)],
    ['长度写的不是数字', tarball(entry('package/a.js', '', { size: 'zz' }), readme)],
    ['末尾带着别的数据', Buffer.concat([whole, Buffer.from('trailing')])],
    ['README 自己断在半途', gzipSync(entry('package/README.md', '# 说明', { size: 5000 }))],
  ])('%s：报错写明损坏', async (_name, packed) => {
    publish(packed);
    expect(await mount().get(REMOTE)).toEqual({ status: 503, body: { error: DAMAGED } });
  });

  it('下载途中连接断开：写明下载中断了，带上原话', async () => {
    publish((_, res) => {
      res.writeHead(200, { 'Content-Length': whole.length });
      res.write(whole.subarray(0, 1000), () => res.destroy());
    });
    expect(await mount().get(REMOTE)).toEqual({
      status: 503,
      body: { error: '下载中断了（terminated），请重试' },
    });
  });

  const TOO_LARGE = '这个包太大，没有读到说明';

  /** 下载量超过上限的 */
  const heavy = (...first: Buffer[]) =>
    gzipSync(tarOf([...first, entry('package/a.bin', randomBytes(40 * MIB)), readme]), { level: 0 });
  /** 下载量很小、解开后的量超过上限的 */
  const bomb = (...first: Buffer[]) => tarball(...first, entry('package/a.bin', Buffer.alloc(140 * MIB)), readme);

  it('下载量超过上限就断开、报错', async () => {
    const closed = vi.fn();
    publish((_, res) => {
      res.on('close', () => closed(res.writableFinished));
      res.end(heavy());
    });
    expect(await mount().get(REMOTE)).toEqual({ status: 503, body: { error: TOO_LARGE } });
    await vi.waitFor(() => expect(closed).toHaveBeenCalledWith(false));
  });

  it('解开后的量超过上限就报错：压缩包很小、解开很大的不解完', async () => {
    publish(bomb());
    expect(await mount().get(REMOTE)).toEqual({ status: 503, body: { error: TOO_LARGE } });
  });

  it.each([
    ['下载', 'README', heavy],
    ['解开', 'README.markdown', bomb],
  ])('%s的量超过上限之前已经读到 %s 的，给这一份', async (_name, file, pack) => {
    publish(pack(entry(`package/${file}`, '# 已经读到的')));
    expect(await mount().get(REMOTE)).toEqual({ status: 200, body: { markdown: '# 已经读到的' } });
  });

  it('读到 README 之后压缩包坏了的照旧报损坏', async () => {
    publish(tarball(entry('package/README', '# 已经读到的'), entry('package/a.js', '', { badChecksum: true })));
    expect(await mount().get(REMOTE)).toEqual({ status: 503, body: { error: DAMAGED } });
  });
});

describe('一直不来数据与客户端断开', () => {
  /** 发出压缩包的开头就停住；held 在下载请求到了之后给出这次回应 */
  function stall() {
    let arrived!: (res: ServerResponse) => void;
    const held = new Promise<ServerResponse>(done => {
      arrived = done;
    });
    publish((_, res) => {
      res.write(tarball(manifest).subarray(0, 20));
      arrived(res);
    });
    return held;
  }

  it('下载带 8 秒时限，时限到了断开，写明没有下载完、可以怎么办', async () => {
    const native = AbortSignal.timeout;
    const limits: AbortController[] = [];
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      if (ms !== 8000) return native.call(AbortSignal, ms);
      const limit = new AbortController();
      limits.push(limit);
      return limit.signal;
    });
    const held = stall();
    const reply = mount().get(REMOTE);
    const res = await held;
    // 版本清单与下载各一个
    expect(limits).toHaveLength(2);
    limits[1].abort(new DOMException('时限到了', 'TimeoutError'));
    expect(await reply).toEqual({
      status: 503,
      body: { error: '8 秒内没有下载完：这个包比较大，或网络太慢。可以重试，或到 npm 的页面上看' },
    });
    await vi.waitFor(() => expect(res.destroyed).toBe(true));
  });

  it('客户端断开时停止下载', async () => {
    const connection = new EventEmitter();
    const held = stall();
    const reply = mount().get(REMOTE, connection);
    const res = await held;
    expect(res.destroyed).toBe(false);
    connection.emit('close');
    await vi.waitFor(() => expect(res.destroyed).toBe(true));
    expect(await reply).toEqual({ status: 503, body: { error: 'This operation was aborted' } });
  });
});
