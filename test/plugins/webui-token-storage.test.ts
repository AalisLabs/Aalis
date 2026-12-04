import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import webuiServerPlugin from '../../packages/plugin-webui-server/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { freePort, isListening } from '../helpers/net.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// persist 模式的 token 存在 storage 里：storage 是必需依赖，它不在时本插件不起；起来时先读回持久化的 token（没有就写下这次
// 生成的），再监听、写 access.txt，第一个请求起认的就是它。
// 真 storage-local 多根（用户根 workspace 在前、内部根 data 在后，映射到数据目录的 state/），token 落在 data 根。
// token 与 access.txt 是凭据：只给本机用户读（0600），已有的 token 文件读回后一并收紧。
// ════════════════════════════════════════════════════════════

const PERSISTED = 'zz-persisted-token-placeholder';
const COOKIE = 'aalis_webui_token';

describe('webui-server 的 token 与访问凭据文件', () => {
  let base: string;
  let app: App;
  let port: number;

  const tokenFile = () => join(base, 'state', 'webui', 'token');
  const accessFile = () => join(base, 'state', 'webui', 'access.txt');
  const seedToken = () => {
    mkdirSync(join(base, 'state', 'webui'), { recursive: true });
    writeFileSync(tokenFile(), PERSISTED);
  };
  const accessToken = (): string | undefined => {
    if (!existsSync(accessFile())) return undefined;
    return /^Token: (.+)$/m.exec(readFileSync(accessFile(), 'utf-8'))?.[1];
  };

  const storageLocal = () =>
    app.plugin(storageLocalPlugin, {
      roots: ['workspace'].map(name => ({
        name,
        path: join(base, name),
        label: name,
        kind: name,
        browsable: true,
        readable: true,
        writable: true,
        deletable: true,
      })),
    });
  const webui = () => app.plugin(webuiServerPlugin, { port, host: '127.0.0.1', autoOpen: false });

  /** `?token=` 一键登录的状态码：302 = token 被认，401 = 不认 */
  const loginStatus = async (token: string): Promise<number> =>
    (await fetch(`http://127.0.0.1:${port}/?token=${token}`, { redirect: 'manual' })).status;
  /** 带 cookie 访问任意受保护 API：认证通过时落到 /api 的 404，不通过是 401 */
  const cookieStatus = async (token: string): Promise<number> =>
    (await fetch(`http://127.0.0.1:${port}/api/zz-probe`, { headers: { Cookie: `${COOKIE}=${token}` } })).status;

  async function waitUntil(cond: () => boolean | Promise<boolean>, what: string): Promise<void> {
    for (let i = 0; i < 150; i++) {
      try {
        if (await cond()) return;
      } catch {
        /* 服务尚未监听 */
      }
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error(`等待超时: ${what}`);
  }

  /** 服务在监听、且 listen 回调写出了 access.txt */
  const listening = () => waitUntil(async () => accessToken() !== undefined, 'WebUI 监听并写出 access.txt');

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'aalis-webui-token-'));
    mkdirSync(join(base, 'state'), { recursive: true });
    mkdirSync(join(base, 'workspace'), { recursive: true });
    port = await freePort();
    app = new App({ logLevel: 'error' });
    provideEvents(app);
    provideHostPaths(app, base);
    await registerNetwork(app);
  });

  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('storage 不在时不起、不监听；storage 起来之后才起', async () => {
    await webui();
    await pluginsSettled(app);
    expect(app.plugins.getPlugin(webuiServerPlugin.name)?.state).toBe('pending');
    expect(await isListening(port)).toBe(false);

    await storageLocal();
    await pluginsSettled(app);
    await waitUntil(() => isListening(port), 'WebUI 开始监听');
  });

  it('已有持久化 token：沿用它，旧 cookie 与一键登录照常可用', async () => {
    seedToken();
    await storageLocal();
    await webui();
    await listening();

    expect(await loginStatus(PERSISTED)).toBe(302);
    expect(await cookieStatus(PERSISTED)).not.toBe(401);
    expect(accessToken()).toBe(PERSISTED);
    expect(readFileSync(tokenFile(), 'utf-8')).toBe(PERSISTED);
  });

  it('没有 token 文件：建起持久化文件，与 access.txt 一致', async () => {
    await storageLocal();
    await webui();
    await listening();

    expect(existsSync(tokenFile()), 'persist 不得退化成 ephemeral').toBe(true);
    const persisted = readFileSync(tokenFile(), 'utf-8');
    expect(accessToken()).toBe(persisted);
    expect(await loginStatus(persisted)).toBe(302);
  });

  it.each([
    ['已有 token 文件（权限 0644）', true],
    ['没有 token 文件', false],
  ])('token 与 access.txt 写出后只给本机用户读（0600）：%s', async (_label, seeded) => {
    if (seeded) {
      seedToken();
      chmodSync(tokenFile(), 0o644);
    }
    await storageLocal();
    await webui();
    await listening();

    const mode = (file: string) => statSync(file).mode & 0o777;
    expect(mode(tokenFile())).toBe(0o600);
    expect(mode(accessFile())).toBe(0o600);
  });

  it('读回 token 还没落定时不监听：access.txt 从第一次写起就是持久化 token', async () => {
    // 假 storage 卡住 token 的读取：不等读回就监听的话，会先用临时 token 写 access.txt、打开浏览器
    let releaseRead = () => {};
    const readGate = new Promise<void>(r => {
      releaseRead = r;
    });
    const accessWrites: string[] = [];
    const fake = {
      listRoots: () => [{ name: 'data', label: 'Data', kind: 'data', readable: true, writable: true }],
      async readFile(uri: string) {
        if (uri !== 'data:/webui/token') throw new Error(`ENOENT: ${uri}`);
        await readGate;
        return PERSISTED;
      },
      async writeFile(uri: string, data: string) {
        if (uri === 'data:/webui/access.txt') accessWrites.push(data);
      },
    } as unknown as StorageService;
    app.bind({ provide }).provide.use(storage, fake);
    const serving = webui();
    setTimeout(releaseRead, 100);
    await waitUntil(() => accessWrites.length > 0, 'listen 写出 access.txt');
    await serving;

    expect(accessWrites.every(w => w.includes(`Token: ${PERSISTED}`))).toBe(true);
    expect(await loginStatus(PERSISTED)).toBe(302);
  });
});
