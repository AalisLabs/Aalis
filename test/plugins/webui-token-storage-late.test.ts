import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import webuiServerPlugin from '../../packages/plugin-webui-server/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { provideEvents } from '../fixtures/hubs.js';
import { freePort } from '../helpers/net.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// persist 模式的 token 跟随 storage 读回：storage 是 optional、不在激活条件里，一起登记时
// webui-server 可以先于 storage-local 激活。曾经只在 apply 里读一次：那一刻没有 storage，
// 内存里是新随机 token，持久化的那份被晾在一边——旧 cookie 与 `?token=<持久化>` 一律 401，
// access.txt 写成新 token；没有 token 文件时也永远无法建立，persist 退化成 ephemeral。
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
  /**
   * webui 在前：一个占着初始化的插件挡住开门；webui-server 那次登记返回时 storage 还没上线，再登记 storage-local、等它起来，
   * 然后放开，storage 因此在 webui-server 初始化完之后、开门之前上线
   */
  async function webuiThenStorage(): Promise<void> {
    let release = () => {};
    const gate = new Promise<void>(r => {
      release = r;
    });
    const holding = app.plugin(
      definePlugin({
        name: 'zz-hold-open',
        async apply() {
          await gate;
        },
      }),
    );
    await webui();
    await storageLocal();
    release();
    await holding;
  }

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
  });

  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('webui 在前、storage 在开门之前上线，已有持久化 token：沿用它，旧 cookie 与一键登录照常可用', async () => {
    seedToken();
    await webuiThenStorage();
    await pluginsSettled(app);
    await listening();

    expect(await loginStatus(PERSISTED)).toBe(302);
    expect(await cookieStatus(PERSISTED)).not.toBe(401);
    expect(accessToken()).toBe(PERSISTED);
    expect(readFileSync(tokenFile(), 'utf-8')).toBe(PERSISTED);
  });

  it('webui 在前、storage 在开门之前上线，没有 token 文件：建起持久化文件，与 access.txt 一致', async () => {
    await webuiThenStorage();
    await pluginsSettled(app);
    await listening();

    expect(existsSync(tokenFile()), 'persist 不得退化成 ephemeral').toBe(true);
    const persisted = readFileSync(tokenFile(), 'utf-8');
    expect(accessToken()).toBe(persisted);
    expect(await loginStatus(persisted)).toBe(302);
  });

  it.each([
    ['已有持久化 token', true],
    ['没有 token 文件', false],
  ])('storage 在前（%s）：行为不变', async (_label, seeded) => {
    if (seeded) seedToken();
    await storageLocal();
    await webui();
    await listening();

    const persisted = readFileSync(tokenFile(), 'utf-8');
    if (seeded) expect(persisted).toBe(PERSISTED);
    expect(accessToken()).toBe(persisted);
    expect(await loginStatus(persisted)).toBe(302);
  });

  it('storage 在监听之后才上线：读回持久化 token 并重写 access.txt', async () => {
    seedToken();
    await webui();
    await waitUntil(async () => (await loginStatus('zz-wrong')) === 401, 'WebUI 开始监听');
    expect(await loginStatus(PERSISTED), 'storage 未上线时持久化 token 读不到').toBe(401);

    await storageLocal();
    await waitUntil(async () => (await loginStatus(PERSISTED)) === 302, '读回持久化 token');
    await waitUntil(() => accessToken() === PERSISTED, 'access.txt 重写为持久化 token');
    expect(readFileSync(tokenFile(), 'utf-8')).toBe(PERSISTED);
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

  it('storage 在开门前上线、读回尚未落定：监听等读回完成，access.txt 从第一次写起就是持久化 token', async () => {
    // 假 storage 卡住 token 的读取：开门若不等读回，listen 会先用临时 token 写 access.txt、打开浏览器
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

    // 与 storage-local 同样经插件激活上线：等 webui-server 那次登记返回（它的 apply 已过）才发布；发布时这个插件自己还在
    // 初始化，门还没开
    const serving = webui();
    const fakeStorage = definePlugin({
      name: 'zz-fake-storage',
      uses: { provide },
      async apply(caps) {
        await serving;
        caps.provide.use(storage, fake);
      },
    });
    await Promise.all([serving, app.plugin(fakeStorage, {})]);
    await pluginsSettled(app);
    setTimeout(releaseRead, 100);
    await waitUntil(() => accessWrites.length > 0, 'listen 写出 access.txt');

    expect(accessWrites.every(w => w.includes(`Token: ${PERSISTED}`))).toBe(true);
    expect(await loginStatus(PERSISTED)).toBe(302);
  });
});
