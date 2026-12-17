import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { createPackageManager, type PackageManagerDeps } from '../../packages/plugin-package-manager/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';

const pexec = promisify(execFile);

// ════════════════════════════════════════════════════════════
// 安装链 — 对着**真实 npm 子进程**的集成测试
//
// 为什么必须真跑 npm：本仓库是 workspace 形态，走的是 createFsPluginLoader；而
// standalone（脚手架，第一等公民）那条路——写根 dependencies、npm uninstall 摘依赖、
// dry-run 预检——在 monorepo 里一次都不会被执行。mock 掉 npm 的单测能验分支选择，
// 验不了「npm 到底把 package.json 改成什么样」。
//
// 尤其是 peer 预检：曾误信 `--strict-peer-deps` 能挡住「改被别人 peer 依赖的包的版本」，
// 直到真跑才发现 npm 对命令行显式 spec 只 warn 且 exit 0。那条只有真 npm 能证伪。
//
// 联网不可用时整组跳过，不让 CI 因网络红。
//
// 不依赖调用方的 npm 配置：本文件启动的 npm 用空的 userconfig 与 globalconfig、源用 npmmirror、不走代理。调用方的
// userconfig 可能带发布令牌，代理可能按流量计费，都不该被测试用上。
// ════════════════════════════════════════════════════════════

// 探测必须在**顶层**做，不能放 beforeAll：`it.runIf(cond)` 在收集阶段就求值，
// 那时 beforeAll 还没跑，条件恒为初始值，联网用例会被无声跳过（踩过一次）。
// 回滚凭据里记的是真实路径，macOS 的临时目录经符号链接进入
const root = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-install-chain-')));
const npmDir = mkdtempSync(join(tmpdir(), 'aalis-install-chain-npm-'));
const emptyUserconfig = join(npmDir, 'npmrc');
/** npm 不让同一个文件既当 userconfig 又当 globalconfig */
const emptyGlobalconfig = join(npmDir, 'global-npmrc');
for (const file of [emptyUserconfig, emptyGlobalconfig]) writeFileSync(file, '');

/**
 * 就地把 env 改成给 npm 的环境：删掉调用方的 npm 配置（经 npm 启动的进程里，调用方配置里的项会以 npm_config_*
 * 出现在环境里）与所有以 proxy 结尾的变量（NO_PROXY 一并删掉无害），userconfig 与 globalconfig 都指向空文件，
 * 源用 npmmirror。
 */
function isolateNpm(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const key of Object.keys(env)) {
    if (/^npm_config_|proxy$/i.test(key)) delete env[key];
  }
  env.NPM_CONFIG_USERCONFIG = emptyUserconfig;
  env.NPM_CONFIG_GLOBALCONFIG = emptyGlobalconfig;
  env.NPM_CONFIG_REGISTRY = 'https://registry.npmmirror.com';
  return env;
}
// 本文件启动的 npm 都继承 process.env，插件给 npm 的 env 也是叠在 process.env 上的整份环境，所以改它本身
isolateNpm(process.env);

interface ExecOpts {
  input?: string | Uint8Array;
  cwd?: string;
  timeout?: number;
  env?: Record<string, string | undefined>;
}

/** 真实 process 服务：直接 spawn，不 mock。env 与本地实现同样叠加在 process.env 之上。 */
const realProc = {
  async execFile(cmd: string, args: readonly string[], opts?: ExecOpts) {
    try {
      const child = pexec(cmd, [...args], {
        cwd: opts?.cwd,
        timeout: opts?.timeout,
        env: { ...process.env, ...opts?.env },
        maxBuffer: 32 * 1024 * 1024,
      });
      child.child.stdin?.end(opts?.input);
      const { stdout, stderr } = await child;
      return { stdout, stderr, code: 0 };
    } catch (e) {
      const err = new Error((e as Error).message) as Error & { result?: unknown };
      const ex = e as { stdout?: string; stderr?: string; code?: number };
      err.result = { stdout: ex.stdout ?? '', stderr: ex.stderr ?? '', code: ex.code ?? 1 };
      throw err;
    }
  },
  async readExternalFile(p: string) {
    return new Uint8Array(readFileSync(p));
  },
  /** 预检要在项目副本里跑（不碰 live tree），这里给真实临时目录。 */
  async makeTempDir(prefix: string) {
    const dir = mkdtempSync(join(tmpdir(), `aalis-${prefix}-`));
    return { path: dir, cleanup: async () => rmSync(dir, { recursive: true, force: true }) };
  },
} as unknown as PackageManagerDeps['proc'];

// 安装用例用普通包验证 npm 对项目的实际改动。装前查询与装后读取都为目标包补上相同的市场关键词。
function withMarketKeywords(name: string, keywords: string[]): PackageManagerDeps['proc'] {
  return {
    ...realProc,
    readExternalFile: async (path: string) => {
      const bytes = await realProc.readExternalFile(path);
      if (!path.endsWith(`/node_modules/${name}/package.json`)) return bytes;
      return Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(bytes).toString()), keywords }));
    },
    execFile: (cmd: string, args: readonly string[], opts?: ExecOpts) =>
      cmd === 'npm' && args[0] === 'view'
        ? Promise.resolve({ stdout: JSON.stringify(keywords), stderr: '', code: 0 })
        : realProc.execFile(cmd, args, opts),
  } as PackageManagerDeps['proc'];
}

function makePm(projectRoot: string, restarts: unknown[] = [], proc: PackageManagerDeps['proc'] = realProc) {
  return createPackageManager({
    proc,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    signal: new AbortController().signal,
    // 网络服务直连时给的就是去掉代理变量的宿主环境；process.env 已隔离过，没有代理变量
    npmEnv: () => process.env,
    projectRoot: () => projectRoot,
    readText: async p => {
      try {
        return Buffer.from(await proc.readExternalFile(p)).toString();
      } catch {
        return undefined;
      }
    },
    rescanPlugins: async () => [],
    definition: () => undefined,
    loaded: () => false,
    loadFailure: () => undefined,
    isPluginRegistered: () => false,
    pluginStatus: () => [],
    services: { names: () => [], inspect: () => [] },
    declaredProvides: () => [],
    unloadPlugin: async () => {},
    recoveryChannelProviders: () => [],
    cleanupConfig: async () => undefined,
    reloadPlugin: async () => false,
    restartApp: r => {
      restarts.push(r);
    },
  });
}

const deps = (p: string): Record<string, string> =>
  (JSON.parse(readFileSync(join(p, 'package.json'), 'utf-8')).dependencies ?? {}) as Record<string, string>;

// 脚手架形态：有 package.json，**无** pnpm-workspace.yaml、无 packages/
writeFileSync(
  join(root, 'package.json'),
  JSON.stringify({ name: 'probe', version: '1.0.0', private: true, dependencies: {} }, null, 2),
);
/** registry 可达吗——真装一个极小的包来判。不可达则整组联网用例跳过，不让 CI 因网络红。 */
const npmUsable = await (async () => {
  try {
    await pexec('npm', ['install', 'is-odd@3.0.0', '--no-audit', '--no-fund'], { cwd: root, timeout: 180_000 });
    return existsSync(join(root, 'node_modules/is-odd/package.json'));
  } catch {
    return false;
  }
})();

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(npmDir, { recursive: true, force: true });
});

describe('安装链（真实 npm）', () => {
  it('调用方的 userconfig、npm 配置与代理传不进本文件启动的 npm（不联网）', async () => {
    // 本文件启动的 npm 不另传 env，继承的就是 process.env：它得已经隔离过
    const inherited = await pexec('npm', ['config', 'get', 'userconfig', 'registry', 'proxy', 'https-proxy'], {
      cwd: npmDir,
    });
    expect(inherited.stdout).toBe(
      `userconfig=${emptyUserconfig}\nregistry=https://registry.npmmirror.com\nproxy=null\nhttps-proxy=null\n`,
    );

    const callerRc = join(npmDir, 'caller-npmrc');
    writeFileSync(callerRc, 'init-author-name=caller-userconfig\n');
    const proxy = 'http://127.0.0.1:9';
    const env = isolateNpm({
      ...process.env,
      NPM_CONFIG_USERCONFIG: callerRc,
      npm_config_init_author_name: 'caller-exported',
      HTTPS_PROXY: proxy,
      NO_PROXY: 'localhost',
      npm_config_proxy: proxy,
    });
    const { stdout } = await pexec('npm', ['config', 'get', 'init-author-name', 'registry', 'proxy'], {
      cwd: npmDir,
      env,
    });
    expect(stdout).toBe('init-author-name=\nregistry=https://registry.npmmirror.com\nproxy=null\n');
    expect(Object.keys(env).filter(key => /proxy$/i.test(key))).toEqual([]);
  }, 60_000);

  it.runIf(npmUsable)(
    '卸载：把包从根 dependencies 里摘掉（只 dispose 运行时实例不够，重启后会复活）',
    async () => {
      expect(deps(root)['is-odd']).toBeDefined();
      const metaPath = join(root, 'node_modules/is-odd/package.json');
      const orig = JSON.parse(readFileSync(metaPath, 'utf-8')) as Record<string, unknown>;

      // 类型闸先验：is-odd 原样（无 aalis 关键词）不该被市场卸载——它不是插件。
      const refused = await makePm(root).uninstall('is-odd');
      expect(refused.ok).toBe(false);
      expect(toSource(refused.message)).toContain('不是可装卸的插件');
      expect(deps(root)['is-odd'], '被拒时根依赖不能动').toBeDefined();

      // 打上关键词让它成为「插件」，再验真正的卸载路径。
      writeFileSync(metaPath, JSON.stringify({ ...orig, keywords: ['aalis', 'aalis-plugin'] }, null, 2));
      const r = await makePm(root).uninstall('is-odd');
      expect(r.ok).toBe(true);
      expect(deps(root)['is-odd']).toBeUndefined();
    },
    240_000,
  );

  it.runIf(npmUsable)(
    'standalone 安装：写根 dependencies + node_modules，且不建 packages/ 死目录',
    async () => {
      // 真 npm view 读出 is-odd 没有 Aalis 类型关键词 → 装前类型闸拒装，项目一字不动
      const before = readFileSync(join(root, 'package.json'), 'utf-8');
      const refused = await makePm(root).install('is-odd@3.0.0');
      expect(refused.ok).toBe(false);
      expect(toSource(refused.message)).toContain('非插件包');
      expect(readFileSync(join(root, 'package.json'), 'utf-8')).toBe(before);

      const r = await makePm(root, [], withMarketKeywords('is-odd', ['aalis', 'aalis-interface'])).install(
        'is-odd@3.0.0',
      );
      expect(r.ok).toBe(true);
      expect(deps(root)['is-odd']).toBeDefined();
      expect(existsSync(join(root, 'node_modules/is-odd/package.json'))).toBe(true);
      // 旧实现会解包到 packages/<dir>，而 node_modules 加载器只读根 dependencies → 永不加载
      expect(existsSync(join(root, 'packages'))).toBe(false);
    },
    240_000,
  );

  it.runIf(npmUsable)(
    '批量更新：真装 + 回滚凭据快照 package.json 与 lockfile（只回其一会得到「声明旧版、锁定新版」）',
    async () => {
      const restarts: Array<{ restore: Array<{ path: string; content: string }> }> = [];
      const before = readFileSync(join(root, 'package.json'), 'utf-8');
      const r = await makePm(root, restarts).update([{ name: 'is-odd', version: '3.0.1' }]);
      expect(r.ok).toBe(true);
      expect(r.restarting).toBe(true);
      expect(restarts).toHaveLength(1);
      const paths = restarts[0].restore.map(f => f.path);
      expect(paths).toContain(join(root, 'package.json'));
      expect(paths).toContain(join(root, 'package-lock.json'));
      expect(restarts[0].restore[0].content).toBe(before); // 快照是更新前的内容
    },
    240_000,
  );

  it.runIf(npmUsable)(
    'peer 冲突被预检挡住：零文件改动、不重启（npm 对显式 spec 只 warn 且 exit 0，退出码不可信）',
    async () => {
      const p = mkdtempSync(join(tmpdir(), 'aalis-peer-'));
      try {
        writeFileSync(
          join(p, 'package.json'),
          JSON.stringify(
            { name: 'peer', version: '1.0.0', private: true, dependencies: { react: '18.2.0', 'react-dom': '18.2.0' } },
            null,
            2,
          ),
        );
        await pexec('npm', ['install', '--no-audit', '--no-fund'], { cwd: p, timeout: 240_000 });
        const before = readFileSync(join(p, 'package.json'), 'utf-8');
        const restarts: unknown[] = [];
        // react-dom@18.2.0 的 peer 要 react@^18.2.0，把 react 升到 19 必须被挡下
        // （用升级而非降级：降级另有守卫会更早拒掉，就测不到预检这一层了）
        const r = await makePm(p, restarts).update([{ name: 'react', version: '19.0.0' }]);
        expect(r.ok).toBe(false);
        expect(r.conflicts?.some(c => toSource(c).includes('react-dom'))).toBe(true);
        expect(restarts).toHaveLength(0);
        expect(readFileSync(join(p, 'package.json'), 'utf-8')).toBe(before);
        expect(JSON.parse(readFileSync(join(p, 'node_modules/react/package.json'), 'utf-8')).version).toBe('18.2.0');
      } finally {
        rmSync(p, { recursive: true, force: true });
      }
    },
    480_000,
  );

  it.runIf(npmUsable)(
    '用户 .npmrc 有 legacy-peer-deps=true 时仍拦得住（预检在副本里跑 + 环境变量压制）',
    async () => {
      // 这是「预检必须隔离到副本」的核心理由之一：legacy-peer-deps=true 是 React 生态
      // 常见 workaround，它会让 npm **完全不报** peer 告警——若预检在项目根跑，唯一的
      // 护栏就此静默失效，冲突被放行。
      const p = mkdtempSync(join(tmpdir(), 'aalis-legacy-'));
      try {
        writeFileSync(
          join(p, 'package.json'),
          JSON.stringify(
            { name: 'lg', version: '1.0.0', private: true, dependencies: { react: '18.2.0', 'react-dom': '18.2.0' } },
            null,
            2,
          ),
        );
        writeFileSync(join(p, '.npmrc'), 'legacy-peer-deps=true\n');
        await pexec('npm', ['install', '--no-audit', '--no-fund'], { cwd: p, timeout: 240_000 });
        const before = readFileSync(join(p, 'package.json'), 'utf-8');
        const r = await makePm(p, []).update([{ name: 'react', version: '19.0.0' }]);
        expect(r.ok).toBe(false);
        expect(r.conflicts?.some(c => toSource(c).includes('react-dom'))).toBe(true);
        expect(readFileSync(join(p, 'package.json'), 'utf-8')).toBe(before);
      } finally {
        rmSync(p, { recursive: true, force: true });
      }
    },
    480_000,
  );

  it.runIf(npmUsable)(
    '安装同样压掉 legacy-peer-deps：项目 .npmrc 开了它，peer 不满足的包仍被 ERESOLVE 拦下',
    async () => {
      // 环境变量压得过项目根的 .npmrc：否则 legacy-peer-deps=true 让 npm 对 peer 不满足一句不报，
      // 照装不误（实测不压时 react-dom@19 会装在 react@18.2.0 旁边）。
      const p = mkdtempSync(join(tmpdir(), 'aalis-legacy-install-'));
      try {
        writeFileSync(
          join(p, 'package.json'),
          JSON.stringify({ name: 'li', version: '1.0.0', private: true, dependencies: { react: '18.2.0' } }, null, 2),
        );
        writeFileSync(join(p, '.npmrc'), 'legacy-peer-deps=true\n');
        await pexec('npm', ['install', '--no-audit', '--no-fund'], { cwd: p, timeout: 240_000 });
        const before = readFileSync(join(p, 'package.json'), 'utf-8');
        // react-dom@19.0.0 的 peer 要 react@^19.0.0
        const r = await makePm(p, [], withMarketKeywords('react-dom', ['aalis', 'aalis-plugin'])).install(
          'react-dom@19.0.0',
        );
        expect(r.ok).toBe(false);
        expect(toSource(r.message)).toContain('legacy-peer-deps');
        expect(toSource(r.message)).toContain('react-dom');
        expect(readFileSync(join(p, 'package.json'), 'utf-8')).toBe(before);
        expect(existsSync(join(p, 'node_modules/react-dom'))).toBe(false);
      } finally {
        rmSync(p, { recursive: true, force: true });
      }
    },
    480_000,
  );

  it.runIf(npmUsable)(
    '更新真的换掉了 node_modules 里的代码（预检的 --dry-run 会写脏 hidden lockfile，不清则真装被跳过）',
    async () => {
      // 这条只有真跑 npm 才能证伪。实测（npm 10.9.2）：`--dry-run` 不碰 package.json 与
      // package-lock.json，却会把 node_modules/.package-lock.json 写成「目标版本已装」；
      // 紧接着的真装读到它就 `up to date` 什么都不做。症状是 package.json 与 lockfile
      // 都成了新版、node_modules 里仍是旧代码，而旧代码能启动 → 重启成功 → 回滚永不触发
      // → 更新全程空转却报成功，且 lockfile 从此在撒谎（日后 npm ci 会无看守地跳版）。
      const p = mkdtempSync(join(tmpdir(), 'aalis-dryrun-'));
      try {
        writeFileSync(
          join(p, 'package.json'),
          JSON.stringify({ name: 'd', version: '1.0.0', private: true, dependencies: { 'is-odd': '3.0.0' } }, null, 2),
        );
        await pexec('npm', ['install', '--no-audit', '--no-fund'], { cwd: p, timeout: 240_000 });
        const installed = () =>
          JSON.parse(readFileSync(join(p, 'node_modules/is-odd/package.json'), 'utf-8')).version as string;
        expect(installed()).toBe('3.0.0');

        const r = await makePm(p, []).update([{ name: 'is-odd', version: '3.0.1' }]);
        expect(r.ok).toBe(true);
        // 三者必须一致——只要有一个还停在 3.0.0，就是「声明新版、跑旧代码」
        expect(installed()).toBe('3.0.1');
        expect(deps(p)['is-odd']).toContain('3.0.1');
        expect(
          JSON.parse(readFileSync(join(p, 'package-lock.json'), 'utf-8')).packages['node_modules/is-odd'].version,
        ).toBe('3.0.1');
      } finally {
        rmSync(p, { recursive: true, force: true });
      }
    },
    480_000,
  );

  it.runIf(npmUsable)(
    '无 lockfile + caret 范围声明时，执行回滚凭据真的把 node_modules 换回旧版（不能靠范围重解析）',
    async () => {
      // 这是回滚最危险的形态，且是 `create-aalis` 脚手架 + pnpm 的常态组合：
      //   声明是 `^3.0.0`（范围）、无 package-lock.json、node_modules 里是 3.0.0。
      // 更新到 3.0.1 后夭折 → 回滚写回 package.json（仍是 `^3.0.0`）、删掉 npm 新建的锁。
      // 若 postRestore 是裸 `npm install`，它只能按范围重解析 —— 而 `^3.0.0` **覆盖** 3.0.1，
      // 于是刚崩掉的版本被原样装回，node_modules 分毫未变，重启策略却照样打印「已回滚」。
      // 故本用例不止看凭据长相，而是**真跑一遍回滚**再验 node_modules 的实际版本。
      const p = mkdtempSync(join(tmpdir(), 'aalis-nolock-'));
      try {
        writeFileSync(
          join(p, 'package.json'),
          JSON.stringify({ name: 'n', version: '1.0.0', private: true, dependencies: { 'is-odd': '3.0.0' } }, null, 2),
        );
        await pexec('npm', ['install', '--no-audit', '--no-fund'], { cwd: p, timeout: 240_000 });
        // 装好 3.0.0 后把声明改成 caret 范围、删掉锁 —— 即 pnpm/yarn 装出来的工程形态
        writeFileSync(
          join(p, 'package.json'),
          JSON.stringify({ name: 'n', version: '1.0.0', private: true, dependencies: { 'is-odd': '^3.0.0' } }, null, 2),
        );
        rmSync(join(p, 'package-lock.json'), { force: true });
        const installed = () =>
          JSON.parse(readFileSync(join(p, 'node_modules/is-odd/package.json'), 'utf-8')).version as string;
        expect(installed()).toBe('3.0.0');

        const restarts: Array<{
          restore: Array<{ path: string; content: string; deleteIfEmpty?: boolean }>;
          postRestore?: { cmd: string; args: string[]; cwd: string };
        }> = [];
        const r = await makePm(p, restarts).update([{ name: 'is-odd', version: '3.0.1' }]);
        expect(r.ok).toBe(true);
        expect(installed(), '更新本身生效').toBe('3.0.1');

        // ── 逐字执行回滚凭据（与 runtime/src/restart.ts 里回滚的那一段一致）──
        const cred = restarts[0];
        for (const f of cred.restore) {
          if (f.deleteIfEmpty && f.content === '') rmSync(f.path, { force: true });
          else writeFileSync(f.path, f.content);
        }
        expect(existsSync(join(p, 'package-lock.json')), '无锁工程回滚后仍无锁').toBe(false);
        expect(cred.postRestore).toBeDefined();
        await pexec(cred.postRestore!.cmd, cred.postRestore!.args, { cwd: cred.postRestore!.cwd, timeout: 240_000 });

        // 真正的判据：跑回旧代码。此前实测这里仍是 3.0.1（回滚是一句谎话）。
        expect(installed(), '回滚后 node_modules 必须回到旧版').toBe('3.0.0');
        // --no-save 保证声明维持 restore 写回的原样，不被 npm 改写成 `^3.0.0` 之外的东西
        expect(deps(p)['is-odd']).toBe('^3.0.0');
      } finally {
        rmSync(p, { recursive: true, force: true });
      }
    },
    600_000,
  );

  it('工作区护栏：根依赖含 workspace: 协议时拒绝跑 npm（不联网也能验）', async () => {
    const p = mkdtempSync(join(tmpdir(), 'aalis-ws-'));
    try {
      writeFileSync(
        join(p, 'package.json'),
        JSON.stringify({ name: 'w', version: '1.0.0', private: true, dependencies: { foo: 'workspace:*' } }, null, 2),
      );
      // npm 一次都不该被执行：它会在 pnpm 仓库根写出 package-lock.json 与扁平 node_modules。
      // 要数调用次数：护栏失效时，装前类型闸（npm view）或 npm 自己对 workspace: 的报错同样让安装失败，
      // 也不会留下 node_modules，只看 ok 或产物分辨不出护栏是否生效。
      const npmCalls: string[][] = [];
      const pm = makePm(p, [], {
        ...realProc,
        execFile: (cmd: string, args: readonly string[], opts?: ExecOpts) => {
          if (cmd === 'npm') npmCalls.push([...args]);
          return realProc.execFile(cmd, args, opts);
        },
      } as PackageManagerDeps['proc']);
      expect((await pm.install('is-odd')).ok).toBe(false);
      expect(npmCalls, '安装被护栏拦在任何 npm 调用之前').toEqual([]);
      const upd = await pm.update([{ name: 'is-odd', version: '3.0.1' }]);
      expect(upd.ok).toBe(false);
      expect(toSource(upd.message)).toContain('workspace:');
      expect(npmCalls).toEqual([]);
    } finally {
      rmSync(p, { recursive: true, force: true });
    }
  }, 60_000);

  it('`pnpm-workspace.yaml` 的存在**不再**影响任何判定（形态开关已删）', async () => {
    // 旧实现拿这个文件当整体开关，检测到就把整个项目的更新一律拒掉。但它与真正生效的
    // 加载器没有因果关系——加载器是入口文件传给 start 的。于是「私有插件在 packages/、
    // 第三方插件从 npm 来」这种合法分发形态被整体挡死。
    // 现在能不能更新只看**该包自己的来源**。此处根依赖是正常的 registry 范围，故不会再
    // 撞上任何形态类拒绝；它止步于版本守卫（本地没装，读不到已装版本 → 无从判断方向）。
    const p = mkdtempSync(join(tmpdir(), 'aalis-wsl-'));
    try {
      mkdirSync(join(p, 'packages'), { recursive: true });
      writeFileSync(
        join(p, 'package.json'),
        JSON.stringify({ name: 'w', version: '1.0.0', private: true, dependencies: { 'is-odd': '^3.0.0' } }),
      );
      writeFileSync(join(p, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
      const r = await makePm(p).update([{ name: 'is-odd', version: '3.0.1' }]);
      expect(r.ok).toBe(false);
      expect(toSource(r.message), '不该再出现形态类拒绝').not.toContain('工作区');
      expect(toSource(r.message)).toContain('未知'); // 本地版本读不到 → 版本守卫拒绝
    } finally {
      rmSync(p, { recursive: true, force: true });
    }
  }, 60_000);
});
