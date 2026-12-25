import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { downloadTemplate } from '../../packages/create-aalis/src/cli.js';
import { isTextError, resolveText } from '../../packages/schema-i18n/src/index.js';
import source from '../../packages/template/src/index.js';
import { scaffoldPath } from '../fixtures/scaffold-npm.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// create-aalis 下载模板包：对着本机的假包源跑真 npm，取消与一直下载不完的用例另用假 npm。在临时目录里装、导入后就删；取不到、
// 到了时限、装到一半失败、读不进来、格式号不认、当前 Node 不够、中途取消时都写明原因或按取消结束，临时目录与项目目录都不留东西。
//
// 不依赖调用方的 npm 配置：userconfig 与 globalconfig 指向空文件，缓存用本文件自己的，不走代理；npm 配置里的源指向没人监听的
// 端口，取得到就说明用的是用例给的那个源。第一方包用构建产物打包（先 build）。
// ════════════════════════════════════════════════════════════

const PACKAGES = fileURLToPath(new URL('../../packages/', import.meta.url));
const cli = join(PACKAGES, 'create-aalis/src/cli.ts');
const tsx = createRequire(import.meta.url).resolve('tsx');
const TEMPLATE = '@aalis/template';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-template-')));
/** 脚手架在这里建临时目录；npm 与 tsx 也把编译缓存放在这里 */
const temp = join(root, 'tmp');
mkdirSync(temp);
for (const file of ['npmrc', 'global-npmrc']) writeFileSync(join(root, file), '');
for (const key of Object.keys(process.env)) if (/^npm_config_|proxy$/i.test(key)) delete process.env[key];
Object.assign(process.env, {
  TMPDIR: temp,
  NPM_CONFIG_USERCONFIG: join(root, 'npmrc'),
  NPM_CONFIG_GLOBALCONFIG: join(root, 'global-npmrc'),
  NPM_CONFIG_CACHE: join(root, 'cache'),
  NPM_CONFIG_REGISTRY: 'http://127.0.0.1:9',
  NPM_CONFIG_FETCH_RETRIES: '0',
  NPM_CONFIG_UPDATE_NOTIFIER: 'false',
  OLLAMA_HOST: '127.0.0.1:9',
  LANG: 'zh_CN.UTF-8',
});
for (const key of ['LC_ALL', 'LC_MESSAGES']) delete process.env[key];

interface Pack {
  manifest: { name: string; version: string };
  tarball: string;
}

/** 打一个包：dir 里是包的内容，清单写成 manifest */
function pack(dir: string, manifest: Pack['manifest']): Pack {
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
  const tarball = `${dir}.tgz`;
  execFileSync('tar', ['-czf', tarball, '-C', join(dir, '..'), 'package']);
  return { manifest, tarball };
}

function packageDir(): string {
  const dir = join(mkdtempSync(join(root, 'pack-')), 'package');
  mkdirSync(dir);
  return dir;
}

/** 仓库里的包照发布的样子：构建产物，workspace: 换成实际范围 */
function firstParty(name: string): Pack {
  const dir = packageDir();
  cpSync(join(PACKAGES, name, 'dist'), join(dir, 'dist'), { recursive: true });
  return pack(
    dir,
    JSON.parse(readFileSync(join(PACKAGES, name, 'package.json'), 'utf-8').replaceAll('"workspace:', '"')),
  );
}

/** 模板包：入口的内容是 code，没给时包里没有入口文件 */
function templatePack(version: string, code?: string, scripts?: Record<string, string>): Pack {
  const dir = packageDir();
  if (code !== undefined) writeFileSync(join(dir, 'index.js'), code);
  return pack(dir, { name: TEMPLATE, version, type: 'module', main: 'index.js', scripts } as Pack['manifest']);
}

/** 只有几个字段的模板包 */
const stubTemplate = (version: string, fields: Record<string, unknown>, scripts?: Record<string, string>) =>
  templatePack(version, `export default ${JSON.stringify({ format: 1, minNode: '24.0.0', ...fields })};`, scripts);

const servers: Server[] = [];
/**
 * 假包源：tags 是模板包的标签（不给时 latest 指它唯一的一版），别的包的 latest 一律 0.17.0；version 与 tarball 接管查标签、
 * 取包内容的回应；every 接管每一次请求；maxAge 为回应可以缓存几秒。
 * 同时跑的脚手架各查各的，每个包一次回全部版本
 */
async function registry(
  packs: Pack[],
  options: {
    tags?: Record<string, string>;
    version?: (response: ServerResponse) => void;
    tarball?: (response: ServerResponse) => void;
    every?: (request: IncomingMessage) => void;
    maxAge?: number;
  } = {},
): Promise<string> {
  const server = createServer((request, response) => {
    if (options.every) return options.every(request);
    const [, path] = /^\/([^?]*)/.exec(decodeURIComponent(request.url ?? '/')) ?? [];
    const json = (body: unknown, status = 200) => {
      response.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': `max-age=${options.maxAge ?? 0}`,
      });
      response.end(JSON.stringify(body));
    };
    const file = packs.find(p => path === `${p.manifest.name}/-/${p.manifest.version}.tgz`);
    if (file) {
      if (options.tarball) options.tarball(response);
      else response.end(readFileSync(file.tarball));
      return;
    }
    const versions = packs.filter(p => path === p.manifest.name || path?.startsWith(`${p.manifest.name}/`));
    const name = versions[0]?.manifest.name;
    if (!name) return path?.startsWith(TEMPLATE) ? json({ error: 'Not found' }, 404) : json({ version: '0.17.0' });
    const tags = (name === TEMPLATE && options.tags) || { latest: versions[0].manifest.version };
    if (path !== name) {
      if (options.version) return options.version(response);
      const version = tags[path?.slice(name.length + 1) ?? ''];
      return version ? json({ version }) : json({ error: 'version not found' }, 404);
    }
    json({
      name,
      'dist-tags': tags,
      versions: Object.fromEntries(
        versions.map(({ manifest }) => [
          manifest.version,
          { ...manifest, dist: { tarball: `http://${request.headers.host}/${name}/-/${manifest.version}.tgz` } },
        ]),
      ),
    });
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('未监听 TCP');
  return `http://127.0.0.1:${address.port}`;
}

/** 下载时说的话，照原文 */
let said: string[] = [];
const download = (url?: string, channel?: 'rc', cancel?: AbortSignal) =>
  downloadTemplate({ registry: url, channel }, text => said.push(text.source), cancel);

/** 应当失败的下载：回报错全文（中文） */
async function failure(url: string): Promise<string> {
  const error = await download(url).then(
    () => undefined,
    (err: unknown) => err,
  );
  if (!isTextError(error)) throw error ?? new Error('应当失败');
  return resolveText(error.text, ['zh-CN']);
}

/** 跑真 CLI：stdin 是管道，env 另加几项环境变量。ready 在它起来之后调用，可以往它发信号 */
async function create(
  args: string[],
  ready?: (child: ReturnType<typeof spawn>) => void,
  env: Record<string, string | undefined> = {},
) {
  const cwd = mkdtempSync(join(root, 'cwd-'));
  const child = spawn(process.execPath, ['--import', tsx, cli, ...args], {
    cwd,
    timeout: 60_000,
    env: { ...process.env, ...env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => {
    stdout += String(chunk);
  });
  child.stderr.on('data', chunk => {
    stderr += String(chunk);
  });
  ready?.(child);
  const code = await new Promise(resolve => child.on('close', resolve));
  return { cwd, code, stdout, stderr };
}

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
/** 取消之后 stderr 的全部内容 */
const CANCELLED = '\n已取消，没有生成任何文件。\n';
const handlers = () => SIGNALS.map(name => process.listenerCount(name));
const before = handlers();
afterEach(async () => {
  said = [];
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  expect(
    readdirSync(temp).filter(name => name.startsWith('create-aalis-')),
    '不留脚手架的临时目录',
  ).toEqual([]);
  expect(handlers(), '下载完撤掉信号的处理：之后装依赖时 Ctrl+C 照常结束进程').toEqual(before);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('下载模板包（真 npm，本机的假包源）', { timeout: 60_000 }, () => {
  it('正常：装上仓库里的模板包与它的依赖，照它生成项目', async () => {
    const url = await registry(['template', 'schema-i18n', 'util-node-net-address'].map(firstParty));
    const { cwd, code, stdout, stderr } = await create(['my-bot', '--yes', '--no-install', '--registry', url]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(stdout, '取模板时 npm 的输出不进终端').not.toMatch(/added \d+ packages?/);
    expect(stdout, '字典随模板包来，结尾的「下一步」照样按显示语言').toContain('下一步：\n  cd my-bot && npm install');
    const enabled = source.pluginSet({ tier: 'standard', picks: source.defaultPicks('standard', false) }, true);
    const versions = new Map(source.dependencyNames(enabled).map(name => [name, '^0.17.0']));
    const project = { projectName: 'my-bot', versions, enabled, ui: 'zh-CN', languages: ['zh-CN', 'en'] } as const;
    for (const { path, text } of source.render({ ...project, ollama: 'http://127.0.0.1:9' })) {
      expect(readFileSync(join(cwd, 'my-bot', path), 'utf-8'), path).toBe(text);
    }
  });

  it('--channel rc 取到预发布的模板；不给渠道时取 latest 指的那一版', async () => {
    const packs = [
      stubTemplate('0.1.0', { marker: 'latest' }),
      stubTemplate('0.2.0-beta.1', { marker: 'beta' }),
      stubTemplate('0.2.0-rc.1', { marker: 'rc' }),
    ];
    const url = await registry(packs, { tags: { latest: '0.1.0', beta: '0.2.0-beta.1', rc: '0.2.0-rc.1' } });
    expect(await download(url, 'rc')).toMatchObject({ marker: 'rc' });
    expect(await download(url)).toMatchObject({ marker: 'latest' });
    expect(said).toEqual(['正在下载模板…', '正在下载模板…']);
  });

  it('给了渠道而模板没有够成熟的版本：取 latest 指的那一版，并说出来', async () => {
    const url = await registry([stubTemplate('0.2.0-beta.1', { marker: 'beta' })]);
    expect(await download(url, 'rc')).toMatchObject({ marker: 'beta' });
    expect(said.at(-1)).toContain('模板包 @aalis/template 没按 rc 渠道定下版本');
  });

  it('源上没有这个包：写明原因与怎么重试，退出码 1，不生成项目', async () => {
    const url = await registry([]);
    const { cwd, code, stderr } = await create(['my-bot', '--yes', '--registry', url]);
    expect(code).toBe(1);
    expect(stderr.match(/npm error code E404/g), 'npm 的报错显示一次').toHaveLength(1);
    expect(stderr, '不打堆栈').not.toMatch(/^\s+at /m);
    expect(stderr).toContain('没能取到模板包 @aalis/template：源上没有这个包或这个版本（E404）。');
    expect(stderr).toContain('--registry <源地址>');
    expect(stderr, '重试的办法里没有对着项目目录的命令：项目还没生成').not.toMatch(/npm install|npm config set/);
    expect(readdirSync(cwd)).toEqual([]);
  });

  /** 写一份 npm 配置，回它的位置 */
  const npmrc = (text: string) => {
    const file = join(mkdtempSync(join(root, 'npmrc-')), 'npmrc');
    writeFileSync(file, text);
    return file;
  };
  // 模板的档只有一个假名字，--tier 对不上就在下载之后退出，不往下查各包的版本
  const marked = (name: string, version = '0.1.0') => stubTemplate(version, { tiers: [{ name }] });

  it.each<[string, (url: string) => Record<string, string | undefined>]>([
    ['小写的环境变量（npm create 起脚手架时这样传来）', url => ({ npm_config_registry: url })],
    ['大写的环境变量', url => ({ NPM_CONFIG_REGISTRY: url })],
    ['.npmrc 里的源', url => ({ NPM_CONFIG_REGISTRY: undefined, NPM_CONFIG_USERCONFIG: npmrc(`registry=${url}`) })],
    ['.npmrc 里给 @aalis 单独设的源', url => ({ NPM_CONFIG_USERCONFIG: npmrc(`@aalis:registry=${url}`) })],
  ])('没给 --registry：照用户自己的 npm 配置取，%s', async (_how, env) => {
    const url = await registry([marked('configured')]);
    const { stderr } = await create(['my-bot', '--tier', 'x'], undefined, env(url));
    expect(stderr).toContain('请输入 configured');
  });

  it('给了 --registry 的以它为准', async () => {
    const env = { npm_config_registry: await registry([marked('configured')]) };
    const args = ['my-bot', '--tier', 'x', '--registry', await registry([marked('given')])];
    expect((await create(args, undefined, env)).stderr).toContain('请输入 given');
  });

  it.each([
    'npm_config_registry',
    'NPM_CONFIG_REGISTRY',
  ])('给了渠道、没给 --registry：标签也向环境变量 %s 里的源查', async name => {
    const packs = [marked('latest'), marked('rc', '0.2.0-rc.1')];
    const url = await registry(packs, { tags: { latest: '0.1.0', rc: '0.2.0-rc.1' } });
    const { stderr } = await create(['my-bot', '--tier', 'x', '--channel', 'rc'], undefined, { [name]: url });
    expect(stderr).toContain('请输入 rc');
  });

  it('给了渠道、源只写在 .npmrc 里：标签向官方源查，装仍照 npm 的配置', async () => {
    vi.stubEnv('NPM_CONFIG_REGISTRY', undefined);
    vi.stubEnv('NPM_CONFIG_USERCONFIG', npmrc(`registry=${await registry([stubTemplate('0.1.0', { marker: 'x' })])}`));
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(url);
      return new Response(null, { status: 404 });
    });
    onTestFinished(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });
    expect(await download(undefined, 'rc')).toMatchObject({ marker: 'x' });
    const tag = 'https://registry.npmjs.org/@aalis/template';
    expect(asked).toEqual([`${tag}/latest`, `${tag}/rc`]);
  });

  it('不给渠道时不另查标签；源上有了新版就装新版，缓存里没过期的旧清单不算数', async () => {
    const packs = [stubTemplate('0.1.0', { marker: 'old' })];
    const tags = { latest: '0.1.0' };
    const version = vi.fn((response: ServerResponse) => response.end('{}'));
    const url = await registry(packs, { tags, version, maxAge: 300 });
    expect(await download(url)).toMatchObject({ marker: 'old' });
    packs.push(stubTemplate('0.2.0', { marker: 'new' }));
    tags.latest = '0.2.0';
    expect(await download(url)).toMatchObject({ marker: 'new' });
    expect(version).not.toHaveBeenCalled();
  });

  it('一直连不上时隔 1 秒、5 秒各再试一次，几秒就报出来', async () => {
    vi.stubEnv('NPM_CONFIG_FETCH_RETRIES', undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const asked: number[] = [];
    const url = await registry([], {
      every: request => {
        asked.push(Date.now());
        request.socket.destroy();
      },
    });
    expect(await failure(url)).toContain('连不上 npm 源（ECONNRESET）');
    expect(asked).toHaveLength(3);
    expect(asked[2] - asked[0], '从第一次到最后一次；npm 缺省是 70 秒').toBeLessThan(9000);
  });

  it('源收下请求却不回应：每次等 30 秒就换下一次，都等不到时写明连不上源', async () => {
    // npm 里的时限都缩到百分之一：30 秒是 0.3 秒，npm 缺省的 5 分钟是 3 秒
    const clock = join(root, 'npm-clock.cjs');
    writeFileSync(
      clock,
      'const real = setTimeout; globalThis.setTimeout = (run, ms, ...args) => real(run, ms / 100, ...args);',
    );
    vi.stubEnv('NODE_OPTIONS', `--require=${clock}`);
    vi.stubEnv('NPM_CONFIG_FETCH_RETRIES', undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const asked: number[] = [];
    const text = await failure(await registry([], { every: () => asked.push(Date.now()) }));
    expect(asked).toHaveLength(3);
    expect(asked[1] - asked[0], '第一次等了多久').toBeLessThan(2000);
    expect(text).toContain('没能取到模板包 @aalis/template：连不上 npm 源（FETCH_ERROR）。');
  });

  it('npm 配成静默时照样写明原因', async () => {
    vi.stubEnv('NPM_CONFIG_LOGLEVEL', 'silent');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    expect(await failure('http://127.0.0.1:9')).toContain('连不上 npm 源（ECONNREFUSED）');
  });

  it('不跑模板包带的安装脚本', async () => {
    const ran = join(root, 'ran');
    const postinstall = `node -e "require('node:fs').writeFileSync('${ran}', '')"`;
    await download(await registry([stubTemplate('0.1.0', {}, { postinstall })]));
    expect(existsSync(ran)).toBe(false);
  });

  it('装到一半失败（包的内容传到一半断开）：按装依赖失败的分类写明原因', async () => {
    const url = await registry([stubTemplate('0.1.0', {})], {
      tarball: response => {
        response.writeHead(200, { 'content-length': '1000' });
        response.write('half', () => response.destroy());
      },
    });
    const text = await failure(url);
    expect(text).toContain('没能取到模板包 @aalis/template：连不上 npm 源（ECONNRESET）。');
    expect(text).not.toContain('npm config set');
  });

  it.each<[string, string | undefined, string]>([
    ['入口文件不在', undefined, 'Cannot find module'],
    ['入口的语法不对', 'export default {', 'SyntaxError: Unexpected end of input'],
    [
      '它引的依赖不在（Node 的报错有好几行）',
      "import { createRequire } from 'node:module'; createRequire(import.meta.url)('zz-missing');",
      "Cannot find module 'zz-missing'",
    ],
  ])('源上的包是坏的，%s：写明哪个包、什么原因、怎么重试，不打堆栈，退出码 1', async (_what, code, reason) => {
    const { stderr, ...result } = await create([
      'my-bot',
      '--yes',
      '--registry',
      await registry([templatePack('0.1.0', code)]),
    ]);
    expect(result.code).toBe(1);
    const [first, ...rest] = stderr.trimEnd().split('\n');
    expect(first).toMatch(/^模板包 @aalis\/template 装上了，却读不进来：/);
    expect(first).toContain(reason);
    expect(rest, '只剩怎么重试').toEqual([expect.stringMatching(/^重试：重新运行刚才的命令.*--registry <源地址>/)]);
    expect(readdirSync(result.cwd)).toEqual([]);
  });

  it('格式号不认：写明脚手架太旧、改用哪条命令', async () => {
    const url = await registry([stubTemplate('0.9.0', { format: 2 })]);
    expect(await failure(url)).toContain('npm create aalis@latest');
  });

  it('模板要的 Node 比当前的新：写明需要的版本与当前版本', async () => {
    const url = await registry([stubTemplate('0.1.0', { minNode: '99.1.0' })]);
    expect(await failure(url)).toContain(`Aalis 需要 Node.js 99.1.0 起，当前是 ${process.version}`);
  });

  it('查版本时取消：请求当场断开，不再往下装', async () => {
    const asked = deferred();
    const closed = deferred();
    const url = await registry([stubTemplate('0.1.0', {})], {
      version: response => {
        response.on('close', () => closed.resolve());
        asked.resolve();
      },
    });
    const controller = new AbortController();
    const pending = download(url, 'rc', controller.signal);
    await asked.promise;
    const cancelled = Date.now();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await closed.promise;
    expect(Date.now() - cancelled, '不等到查询自己的时限').toBeLessThan(3000);
    expect(said, '取消之后不再说用哪一版').toEqual(['正在下载模板…']);
  });

  it('装到一半取消：npm 停下、连接断开，按 AbortError 结束', async () => {
    const started = deferred();
    const closed = deferred();
    const url = await registry([stubTemplate('0.1.0', {})], {
      tarball: response => {
        response.on('close', () => closed.resolve());
        started.resolve();
      },
    });
    const controller = new AbortController();
    const pending = download(url, undefined, controller.signal);
    await started.promise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await closed.promise;
  });

  it('下载完了还没读进来时取消：同样按取消结束，不接着建项目', async () => {
    const code = `process.kill(process.pid, 'SIGINT');
      await new Promise(resolve => setTimeout(resolve, 100));
      export default { format: 1, minNode: '24.0.0', tiers: [] };`;
    const url = await registry([templatePack('0.1.0', code)]);
    const { stderr, ...result } = await create(['my-bot', '--tier', 'x', '--registry', url]);
    expect({ code: result.code, stderr }).toEqual({ code: 130, stderr: CANCELLED });
  });

  it.each(SIGNALS)('给了渠道、正在查标签时收到 %s：查询当场断开，写明已取消，退出码 130', async signal => {
    const asked = deferred();
    const url = await registry([stubTemplate('0.1.0', {})], { version: () => asked.resolve() });
    let sent = 0;
    const { cwd, code, stdout, stderr } = await create(
      ['my-bot', '--yes', '--channel', 'beta', '--registry', url],
      child =>
        void asked.promise.then(() => {
          sent = Date.now();
          child.kill(signal);
        }),
    );
    expect({ code, stderr }).toEqual({ code: 130, stderr: CANCELLED });
    expect(stdout, '取消之后不再说用哪一版').toMatch(/正在下载模板…\n$/);
    expect(Date.now() - sent, '不等到查询自己的 8 秒时限').toBeLessThan(5000);
    expect(readdirSync(cwd)).toEqual([]);
  });

  // root 不受目录权限限制，删得掉
  describe.skipIf(process.getuid?.() === 0)('临时目录删不掉时结果照旧', () => {
    /** 模板的入口把自己所在的目录改成只读，里面的文件就删不掉；rest 是入口接着的内容 */
    const locked = (rest: string) =>
      registry([
        templatePack('0.1.0', `import { chmodSync } from 'node:fs';\nchmodSync(import.meta.dirname, 0o555);\n${rest}`),
      ]);
    afterEach(() => {
      const left = readdirSync(temp).filter(name => name.startsWith('create-aalis-'));
      for (const name of left) {
        chmodSync(join(temp, name, 'node_modules', TEMPLATE), 0o755);
        rmSync(join(temp, name), { recursive: true });
      }
      expect(left, '确实没删掉').toHaveLength(1);
    });

    it('下载成功的：照常交回模板', async () => {
      const url = await locked("export default { format: 1, minNode: '24.0.0', marker: 'kept' };");
      expect(await download(url)).toMatchObject({ marker: 'kept' });
    });

    it('失败的：报原来的错', async () => {
      expect(await failure(await locked('export default { format: 2 };'))).toContain('npm create aalis@latest');
    });

    it('取消的：仍是取消', async () => {
      const url = await locked(`process.kill(process.pid, 'SIGINT');
        await new Promise(resolve => setTimeout(resolve, 100));
        export default {};`);
      const { code, stderr } = await create(['my-bot', '--yes', '--registry', url]);
      expect({ code, stderr }).toEqual({ code: 130, stderr: CANCELLED });
    });
  });

  it('两分钟的上限从起 npm 算起，查标签的时间不算在内', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    onTestFinished(() => timeout.mockRestore());
    await download(await registry([stubTemplate('0.1.0', {})]), 'rc');
    expect(timeout.mock.calls, '查 latest 与 rc 两个标签，再起 npm').toEqual([[8000], [8000], [120_000]]);
  });

  it('删完临时目录才撤下信号的处理；装完之后才取消的，不再对已经退出的 npm 发信号', async () => {
    const left: string[][] = [];
    const { off } = process;
    const spies = [
      vi.spyOn(process, 'off').mockImplementation((...args) => {
        left.push(readdirSync(temp).filter(name => name.startsWith('create-aalis-')));
        return off.apply(process, args);
      }),
      vi.spyOn(process, 'kill'),
    ];
    onTestFinished(() => {
      for (const spy of spies) spy.mockRestore();
    });
    const controller = new AbortController();
    await download(await registry([stubTemplate('0.1.0', {})]), undefined, controller.signal);
    expect(left).toEqual(SIGNALS.map(() => []));
    controller.abort();
    expect(spies[1]).not.toHaveBeenCalled();
  });
});

describe('不提问的写法下载时收到信号，或一直下载不完（假 npm）', () => {
  /** 假 npm 起来后把自己与子进程的进程号写在这里 */
  const PIDS = join(root, 'pids');
  /** 这个文件在的时候，下面那个不在 npm 进程组里的进程就不退出 */
  const HOLD = join(root, 'hold');
  const started = () =>
    vi.waitFor(() => {
      const pids = readFileSync(PIDS, 'utf-8');
      if (!pids.endsWith('\n')) throw new Error('还没写完');
      return pids.trim().split(' ').map(Number);
    });
  const alive = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  afterEach(() => {
    for (const file of [PIDS, HOLD]) rmSync(file, { force: true });
  });

  /** 下载时用这个假 npm，它起来后照 stop 收场；验过「已取消、退出码 130、没生成项目」，临时目录在 afterEach 里验 */
  async function cancelled(
    npm: string,
    stop: (child: ReturnType<typeof spawn>, pids: number[]) => void | Promise<void>,
  ): Promise<void> {
    let stopped: Promise<void> | undefined;
    const { cwd, code, stderr } = await create(
      ['my-bot', '--yes'],
      child => {
        stopped = started().then(pids => stop(child, pids));
      },
      { PATH: npm },
    );
    await stopped;
    expect({ code, stderr }).toEqual({ code: 130, stderr: CANCELLED });
    expect(readdirSync(cwd)).toEqual([]);
  }
  const dead = (pids: number[]) => vi.waitFor(() => expect(pids.filter(alive)).toEqual([]));

  // 外壳等着真正的 npm，两个都拿着 stderr
  const launcher = scaffoldPath({ template: `sh -c 'echo $PPID $$ > "${PIDS}"; exec sleep 20'\nexit $?` });
  it.each(SIGNALS)('%s：npm 是启动器外壳再起的也当场停下，删掉临时目录，写明已取消，退出码 130', async signal => {
    let pids: number[] = [];
    let sent = 0;
    await cancelled(launcher, (child, running) => {
      pids = running;
      sent = Date.now();
      child.kill(signal);
    });
    expect(Date.now() - sent, '不等 npm 自己跑完').toBeLessThan(10_000);
    await dead(pids);
  });

  it.each([
    [
      'zh-CN',
      [
        '没能取到模板包 @aalis/template：2 分钟内没有下载完，源没有回应，或网络太慢。',
        '重试：重新运行刚才的命令；要换一个源，加 --registry <源地址>（官方源是 https://registry.npmjs.org）。',
        '安装排障：https://aalis.acenyan.com/guide/troubleshooting',
      ],
    ],
    [
      'en',
      [
        'Could not get the template package @aalis/template: The download did not finish within 2 minutes; the registry is not responding, or the network is too slow.',
        'Retry: run the same command again; to use another registry, add --registry <registry address> (the official one is https://registry.npmjs.org).',
        'Install troubleshooting: https://aalis.acenyan.com/guide/troubleshooting',
      ],
    ],
  ])('npm 2 分钟还没退出：当场停掉它，删掉临时目录，写明原因与怎么重试，退出码 1（--lang %s）', async (lang, lines) => {
    // 2 分钟的时限换成 2 秒，别的时限不动
    const clock = join(root, 'cli-clock.mjs');
    writeFileSync(
      clock,
      'const real = AbortSignal.timeout; AbortSignal.timeout = ms => real(ms === 120_000 ? 2000 : ms);',
    );
    const env = { PATH: launcher, NODE_OPTIONS: `--import=${pathToFileURL(clock).href}` };
    const { cwd, code, stderr } = await create(['my-bot', '--yes', '--lang', lang], undefined, env);
    expect({ code, stderr: stderr.trimEnd().split('\n') }).toEqual({ code: 1, stderr: lines });
    expect(readdirSync(cwd)).toEqual([]);
    await dead(await started());
  });

  /** 假 npm：另起一个不在它进程组里的进程拿着 stderr，HOLD 在时不退，脚手架就停在等 npm 收尾这一步；自己接着做 rest */
  const lingering = (rest: string) =>
    scaffoldPath({
      template: `"${process.execPath}" -e 'require("node:child_process").spawn("sh", ["-c", "while [ -e \\"${HOLD}\\" ]; do sleep 0.05; done"], { detached: true, stdio: ["ignore", "ignore", "inherit"] }).unref()'
echo $$ > "${PIDS}"
${rest}`,
    });
  const slow = lingering('exec sleep 20');
  it('一次 Ctrl+C 收到两次 SIGINT（经 npm 起时终端发一次、npm 再转一次）：与收一次的结果相同', async () => {
    writeFileSync(HOLD, '');
    await cancelled(slow, async (child, pids) => {
      child.kill('SIGINT');
      await dead(pids);
      child.kill('SIGINT');
      rmSync(HOLD);
    });
  });

  const exited = lingering('exit 0');
  it('npm 自己已经退出、还有进程拿着它的输出时取消：结果相同', async () => {
    writeFileSync(HOLD, '');
    await cancelled(exited, async (child, pids) => {
      await dead(pids);
      child.kill('SIGINT');
      rmSync(HOLD);
    });
  });
});
