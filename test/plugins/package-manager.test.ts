import { execFileSync, spawnSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { packageManager } from '../../packages/api-package-manager/src/index.js';
import {
  App,
  definePlugin,
  defineService,
  hostConfig,
  hostRestart,
  lifecycle,
  type PluginState,
  pluginSource,
  provide,
  type RestartRollback,
  services,
} from '../../packages/core/src/index.js';
import { createPluginDiscovery } from '../../packages/core/src/plugin-discovery.js';
import packageManagerPlugin, {
  buildUpdateSpecs,
  createPackageManager,
  describeNpmFailure,
  extractPeerConflicts,
  findServiceDependents,
  findUnmetPeers,
  hasWorkspaceProtocol,
  nonMarketKind,
  npmCommand,
  type PackageManagerDeps,
  stripVersion,
  validatePackageSpec,
} from '../../packages/plugin-package-manager/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import { createNodeModulesPluginLoader } from '../../packages/runtime/src/node-modules-loader.js';
import { isTextRef, resolveText, type TextRef, toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp, NO_CONFIG_SYNC } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerNetwork } from '../fixtures/network.js';
import { diskFiles, type FileTable, fsError, memoryFs, type ProjectFs } from '../fixtures/package-manager.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 从被测模块的依赖契约推导类型，避免测试直接 import api 包（knip unlisted-dep）
type ProcessService = PackageManagerDeps['proc'];
type ExecResult = Awaited<ReturnType<ProcessService['execFile']>>;

// ════════════════════════════════════════════════════════════
// package-manager — install/uninstall 集成测试（mock process 服务）
//
// npm 是 process 服务的替身；安装目录多数用例放在内存里，生产接线与要看真文件的用例放在临时目录里。
// ════════════════════════════════════════════════════════════

const ROOT = '/abs';

/**
 * 一个插件实例（服务依赖者闸读的几项）：requires 是它 uses 里 required 的服务；registers 是它此刻登记着的服务（登记方是它），
 * declares 是它的包清单声明要提供的
 */
function snap(
  name: string,
  state: PluginState,
  { registers = [] as string[], declares = [] as string[], requires = [] as string[] } = {},
) {
  return {
    name,
    instanceId: name,
    state,
    registers,
    declares,
    uses: requires.map(service => ({ key: service, service, kind: 'required' as const })),
  };
}
type Snap = ReturnType<typeof snap>;

/** 这些实例此刻的服务登记（登记方是各自的实例 id），另加宿主在根上登记的 host（登记方是空串） */
function registryOf(plugins: readonly Snap[], host: readonly string[]): PackageManagerDeps['services'] {
  const seats = new Map<string, string[]>();
  const add = (service: string, seat: string) => seats.set(service, [...(seats.get(service) ?? []), seat]);
  for (const service of host) add(service, '');
  for (const plugin of plugins) for (const service of plugin.registers) add(service, plugin.instanceId);
  return { names: () => [...seats.keys()], inspect: name => (seats.get(name) ?? []).map(seat => ({ seat })) };
}

/** 各插件包的包清单声明：按插件名，同名实例的 declares 并起来 */
const declaredOf =
  (plugins: readonly Snap[]) =>
  (name: string): string[] =>
    plugins.filter(p => p.name === name).flatMap(p => p.declares);

/** 服务依赖者闸的三样输入都按这些实例给：插件状态、服务登记（另加宿主在根上登记的 host）与包清单声明 */
function usePlugins(deps: PackageManagerDeps, plugins: Snap[], host: readonly string[] = []): void {
  deps.pluginStatus = () => plugins;
  deps.services = registryOf(plugins, host);
  deps.declaredProvides = declaredOf(plugins);
}

type Reinstall = 'fail' | 'noop';

interface Harness {
  deps: PackageManagerDeps;
  files: Map<string, string>;
  /** 起过的 npm（读开机标识的 sysctl 不记） */
  execCalls: Array<{ cmd: string; args: string[]; env?: Record<string, string | undefined> }>;
  /** 会改文件的几步与起过的 npm，按先后一行一条：`函数名 路径…`；目录锁的几步不记 */
  steps: string[];
}

/** 会改文件的几个函数先经 before 再照 fs 做：before 记下或拦下它（抛错即这一步失败），shown 是参数里的路径，chmod 另有权限位 */
function tapWrites(fs: ProjectFs, before: (name: string, shown: string[]) => void): ProjectFs {
  const tapped: Record<string, unknown> = { ...fs };
  for (const name of ['chmod', 'copyFile', 'link', 'rename', 'rm', 'writeFile'] as const) {
    const real = fs[name] as (...args: unknown[]) => Promise<unknown>;
    tapped[name] = async (...args: unknown[]) => {
      if (name === 'chmod') before(name, [args[0] as string, (args[1] as number).toString(8)]);
      else before(name, args.slice(0, ['copyFile', 'link', 'rename'].includes(name) ? 2 : 1) as string[]);
      return real(...args);
    };
  }
  return tapped as unknown as ProjectFs;
}

/**
 * 构造 mock 依赖。
 *
 * `json` 是 readJson 的假文件系统：绝对路径 → 解析后的对象。
 */
function makeHarness(
  opts: {
    /** `npm view <spec> keywords --json` 的原样输出（装前类型闸读它）；缺省为插件关键词。 */
    viewOut?: string;
    /** 让这一步失败：`npm`（装前查类型的 npm view 除外），或会改文件的函数名（目录锁的几步除外）。 */
    failOn?: string;
    /** failOn 是 npm 时的 stderr；缺省为「npm 模拟失败」。 */
    failStderr?: string;
    reinstall?: Reinstall;
    /** `npm view` 失败时的 stderr（装前类型闸连不上源）；不给则照 viewOut 应答。 */
    failView?: string;
    rescan?: string[];
    /** 运行时注册表里已有的插件名 */
    registered?: string[];
    json?: Record<string, Record<string, unknown>>;
    /** 原样返回的文本文件（优先于 json）；用于快照类断言。 */
    text?: Record<string, string>;
    restarts?: Array<{ reason: string; restore: Array<{ path: string; content: string }> }>;
    /** 收集 log.error：npm 的整段输出记在这里。 */
    errors?: string[];
  } = {},
): Harness {
  const execCalls: Harness['execCalls'] = [];
  const steps: Harness['steps'] = [];
  const files = new Map([
    ...Object.entries(opts.json ?? {}).map(([key, value]) => [key, JSON.stringify(value)] as const),
    ...Object.entries(opts.text ?? {}),
  ]);
  const proc = {
    // 预检在副本目录里跑，避免 --dry-run 污染 live tree 的 hidden lockfile
    makeTempDir: vi.fn(async () => ({ path: '/tmp/fake-preflight', cleanup: async () => {} })),
    execFile: vi.fn(
      async (cmd: string, args: readonly string[], o?: { env?: Record<string, string> }): Promise<ExecResult> => {
        if (cmd === '/usr/sbin/sysctl') return { stdout: '', stderr: '', code: 0, signal: null };
        execCalls.push({ cmd, args: [...args], env: o?.env });
        steps.push([cmd, ...args].join(' '));
        if (cmd === 'npm' && args[0] === 'view') {
          if (opts.failView !== undefined) {
            const err = new Error('npm view 失败') as Error & { result?: ExecResult };
            err.result = { stdout: '', stderr: opts.failView, code: 1 } as ExecResult;
            throw err;
          }
          return { stdout: opts.viewOut ?? '["aalis","aalis-plugin"]', stderr: '', code: 0 } as ExecResult;
        }
        const reinstall = cmd === 'npm' && args.includes('--no-save') && opts.reinstall;
        if (reinstall === 'noop') return { code: 0, stdout: '', stderr: '' } as ExecResult;
        if (reinstall || opts.failOn === cmd) {
          const err = new Error(`${cmd} 失败`) as Error & { result?: ExecResult };
          const stderr = reinstall ? 'npm error code E404' : (opts.failStderr ?? `${cmd} 模拟失败`);
          err.result = { stdout: '', stderr, code: 1 } as ExecResult;
          throw err;
        }
        if (cmd === 'npm' && ['install', 'uninstall'].includes(args[0]) && !args.includes('--dry-run')) {
          const path = `${ROOT}/package.json`;
          const root = JSON.parse(files.get(path) ?? '{}');
          root.dependencies ??= {};
          for (const spec of args.slice(1).filter(arg => !arg.startsWith('-'))) {
            const name = stripVersion(spec);
            if (args[0] === 'uninstall') delete root.dependencies[name];
            else {
              const target = `${ROOT}/node_modules/${name}/package.json`;
              const meta = JSON.parse(files.get(target) ?? '{}');
              const version = spec.slice(name.length + 1) || meta.version || '1.0.0';
              files.set(target, JSON.stringify({ keywords: ['aalis-plugin'], ...meta, name, version }));
              root.dependencies[name] = version;
            }
          }
          files.set(path, JSON.stringify(root));
        }
        return { stdout: '', stderr: '', code: 0 } as ExecResult;
      },
    ),
  } as unknown as ProcessService;

  const loaded = (name: string) => (opts.registered ?? ['@scope/foo', 'foo', '@scope/ui']).includes(name);
  const deps: PackageManagerDeps = {
    fs: tapWrites(memoryFs(files), (name, shown) => {
      if (shown[0].includes('.aalis-package-manager.lock')) return;
      steps.push([name, ...shown].join(' '));
      if (name === opts.failOn) throw new Error(`${name} 失败`);
    }),
    platform: process.platform,
    execPath: process.execPath,
    proc,
    log: {
      info: () => {},
      warn: () => {},
      error: (msg: string) => {
        opts.errors?.push(msg);
      },
    },
    signal: new AbortController().signal,
    npmEnv: () => ({ ZZ_NPM_ENV: 'from-network' }),
    projectRoot: () => ROOT,
    rescanPlugins: async () => opts.rescan ?? ['@scope/foo'],
    definition: () => undefined,
    // 默认认为目标已就位（多数用例走成功路径）；需要测失败态的用例显式传 registered: []
    isPluginRegistered: loaded,
    loaded,
    loadFailure: () => undefined,
    pluginStatus: () => [],
    services: { names: () => [], inspect: () => [] },
    declaredProvides: () => [],
    unloadPlugin: vi.fn(),
    recoveryChannelProviders: () => [],
    cleanupConfig: vi.fn(async () => undefined),
    reloadPlugin: vi.fn(async () => true),
    restartApp: vi.fn(r => {
      opts.restarts?.push(r);
    }),
    removeAtExit: vi.fn(),
  };
  return { deps, files, execCalls, steps };
}

it('给已在运行的插件安装：只能重装运行中的那一版（激活时记下的，主实例与具名实例共用）；别的版本与不写版本的在动盘之前拒绝，写明换版本在市场里更新', async () => {
  const { deps, files, execCalls } = makeHarness({ registered: ['foo'], json: { [`${ROOT}/package.json`]: {} } });
  const definition = { name: 'foo' };
  deps.definition = () => definition;
  usePlugins(deps, [snap('foo', 'disabled'), { ...snap('foo', 'active'), instanceId: 'foo:other' }]);
  const manifest = `${ROOT}/node_modules/foo/package.json`;
  const setVersion = (version: string) =>
    files.set(manifest, JSON.stringify({ name: 'foo', version, keywords: ['aalis-plugin'] }));
  setVersion('1.0.0');
  const manager = createPackageManager(deps);
  await manager.ready;
  // 盘上被别处换成了 2.0.0，运行中的照旧是激活时记下的 1.0.0
  setVersion('2.0.0');
  const installs = () => execCalls.filter(call => call.cmd === 'npm' && call.args[0] === 'install');
  for (const spec of ['foo@2.0.0', 'foo@3.0.0', 'foo']) {
    const result = await manager.install(spec);
    expect(result.ok, spec).toBe(false);
    expect(toSource(result.message), spec).toBe(
      'foo 已在运行（运行中的版本：1.0.0），安装只能重装这一版；换版本请在市场里更新它',
    );
  }
  expect(installs()).toEqual([]);
  expect(JSON.parse(files.get(manifest) ?? '{}').version).toBe('2.0.0');
  expect(files.get(`${ROOT}/package.json`)).toBe('{}');
  expect(await manager.install('foo@1.0.0')).toMatchObject({ ok: true, plugin: 'foo' });
  expect(installs()).toHaveLength(1);
});

it('激活时认不出运行中是哪一版（盘上没有包清单）：给它安装一律在动盘之前拒绝', async () => {
  const { deps, execCalls } = makeHarness({ registered: ['foo'], json: { [`${ROOT}/package.json`]: {} } });
  const definition = { name: 'foo' };
  deps.definition = () => definition;
  usePlugins(deps, [snap('foo', 'active')]);
  const manager = createPackageManager(deps);
  await manager.ready;
  const result = await manager.install('foo@1.0.0');
  expect(result.ok).toBe(false);
  expect(toSource(result.message)).toBe(
    'foo 已在运行（运行中的版本：未知），安装只能重装这一版；换版本请在市场里更新它',
  );
  expect(execCalls.filter(call => call.cmd === 'npm' && call.args[0] === 'install')).toEqual([]);
});

it('这次装上、扫描时加载上的插件按这次装上的版本记作运行中的：盘上之后被换了版也只放行重装它', async () => {
  const { deps, files } = makeHarness({ registered: ['foo'], json: { [`${ROOT}/package.json`]: {} } });
  const definition = { name: 'foo' };
  let scanned = false;
  deps.loaded = name => scanned && name === 'foo';
  deps.definition = name => (scanned && name === 'foo' ? definition : undefined);
  deps.rescanPlugins = async () => {
    scanned = true;
    return ['foo'];
  };
  usePlugins(deps, [snap('foo', 'active')]);
  const manager = createPackageManager(deps);
  await manager.ready;
  expect(await manager.install('foo@1.0.0')).toMatchObject({ ok: true, plugin: 'foo' });
  files.set(
    `${ROOT}/node_modules/foo/package.json`,
    JSON.stringify({ name: 'foo', version: '2.0.0', keywords: ['aalis-plugin'] }),
  );
  const result = await manager.install('foo@2.0.0');
  expect(result.ok).toBe(false);
  expect(toSource(result.message)).toContain('运行中的版本：1.0.0');
});

describe('纯函数判据', () => {
  it('hasWorkspaceProtocol：任一依赖块出现 workspace: 即为真', () => {
    expect(hasWorkspaceProtocol({ dependencies: { a: 'workspace:*' } })).toBe(true);
    expect(hasWorkspaceProtocol({ devDependencies: { a: 'workspace:>=0.5.0 <1.0.0' } })).toBe(true);
    expect(hasWorkspaceProtocol({ optionalDependencies: { a: 'workspace:^' } })).toBe(true);
    expect(hasWorkspaceProtocol({ dependencies: { a: '^1.0.0' } })).toBe(false);
    expect(hasWorkspaceProtocol({})).toBe(false);
    expect(hasWorkspaceProtocol(undefined)).toBe(false);
    // 非字符串值不应崩
    expect(hasWorkspaceProtocol({ dependencies: { a: null } as unknown as Record<string, unknown> })).toBe(false);
  });

  it('nonMarketKind：只有插件与客户端（网页前端与终端客户端，关键词 aalis-interface）归市场装卸，其余给出种类码', () => {
    expect(nonMarketKind(['aalis', 'aalis-plugin'])).toBeUndefined();
    expect(nonMarketKind(['aalis', 'aalis-interface'])).toBeUndefined();
    expect(nonMarketKind(['aalis-core'])).toBe('core');
    expect(nonMarketKind(['aalis-runtime'])).toBe('runtime');
    expect(nonMarketKind(['aalis-api'])).toBe('api');
    expect(nonMarketKind(['aalis-schema'])).toBe('schema');
    expect(nonMarketKind(['aalis-util'])).toBe('util');
    expect(nonMarketKind(['odd', 'even'])).toBe('other');
    expect(nonMarketKind(undefined)).toBe('other');
    expect(nonMarketKind('aalis-plugin'), '非数组的 keywords 不算声明').toBe('other');
  });

  describe('findServiceDependents（卸载护栏：断服务依赖检测）', () => {
    /** 按这些实例判卸载 target 会打断谁：服务登记另加宿主在根上登记的 host */
    const dependentsOf = (target: string, plugins: Snap[], host: readonly string[] = []) =>
      findServiceDependents(target, plugins, registryOf(plugins, host), declaredOf(plugins));
    const openai = snap('@aalis/plugin-llm-openai', 'active', { registers: ['llm'], declares: ['llm'] });
    const agent = snap('@aalis/plugin-agent', 'active', {
      registers: ['agent'],
      declares: ['agent'],
      requires: ['llm'],
    });
    const deepseek = snap('@aalis/plugin-llm-deepseek', 'active', { registers: ['llm'], declares: ['llm'] });

    it('删了某服务的唯一登记方 → 列出受影响的依赖方', () => {
      expect(dependentsOf(openai.name, [openai, agent])).toEqual([agent.name]);
    });

    it.each(['active', 'activating'] as const)('还有别的插件登记着（%s）→ 删了不致命，无依赖方阻断', state => {
      expect(dependentsOf(openai.name, [openai, agent, { ...deepseek, state }])).toEqual([]);
    });

    it('宿主在根上登记着同一个服务 → 删了不致命', () => {
      expect(dependentsOf(openai.name, [openai, agent], ['llm'])).toEqual([]);
    });

    it('目标不提供任何服务 → 空', () => {
      expect(dependentsOf(agent.name, [openai, agent, deepseek])).toEqual([]);
    });

    it.each([
      'activating',
      'disabled',
      'error',
      'pending',
    ] as const)('另一个插件只是包清单声明了、此刻没有登记（%s）→ 不算替代，照样列出依赖方', state => {
      expect(dependentsOf(openai.name, [openai, agent, { ...deepseek, state, registers: [] }])).toEqual([agent.name]);
    });

    it('另一个插件正在关（deactivating）、条目还没撤回 → 不算替代，照样列出依赖方', () => {
      expect(dependentsOf(openai.name, [openai, agent, { ...deepseek, state: 'deactivating' }])).toEqual([agent.name]);
    });

    it.each(['disabled', 'disposed'] as const)('依赖方为 %s，不会被打断 → 不列出', state => {
      expect(dependentsOf(openai.name, [openai, { ...agent, state }])).toEqual([]);
    });

    it('依赖方正在关（deactivating）：还没定下来，关完可能再起 → 照样列出', () => {
      expect(dependentsOf(openai.name, [openai, { ...agent, state: 'deactivating' }])).toEqual([agent.name]);
    });

    it.each([
      'error',
      'disabled',
    ] as const)('目标自己为 %s（没在提供，只有包清单声明）→ 卸掉它断不了谁，不列出依赖方', state => {
      expect(
        dependentsOf(openai.name, [
          { ...openai, state, registers: [] },
          { ...agent, state: 'pending' },
        ]),
      ).toEqual([]);
    });

    it('目标自己正在关（deactivating）：还没定下来、关完可能再起，与在激活同样对待，包清单声明的都算 → 列出依赖方', () => {
      expect(dependentsOf(openai.name, [{ ...openai, state: 'deactivating' }, agent])).toEqual([agent.name]);
      expect(dependentsOf(openai.name, [{ ...openai, state: 'deactivating', registers: [] }, agent])).toEqual([
        agent.name,
      ]);
    });

    it('目标在运行却没登记它声明的服务（运行中撤回了）→ 依赖方本来就缺，卸掉它断不了谁', () => {
      expect(
        dependentsOf(openai.name, [
          { ...openai, registers: [] },
          { ...agent, state: 'pending' },
        ]),
      ).toEqual([]);
    });

    it('目标在激活中：已登记的与包清单声明还没登记的都算它马上就提供的', () => {
      const target = snap('@aalis/plugin-memory-sqlite', 'activating', {
        registers: ['memory'],
        declares: ['memory', 'kv'],
      });
      const kvUser = snap('@aalis/plugin-kv-user', 'pending', { requires: ['kv'] });
      expect(dependentsOf(target.name, [target, kvUser])).toEqual([kvUser.name]);
    });

    it('目标 pending 而缺服务（按共享判据，它自己无法启动）→ 卸掉它断不了谁，不列出依赖方', () => {
      const target = snap('@aalis/plugin-memory-vector', 'pending', {
        declares: ['semantic-memory'],
        requires: ['embedding'],
      });
      const dependent = snap('@aalis/plugin-recall', 'pending', { requires: ['semantic-memory'] });
      expect(dependentsOf(target.name, [target, dependent])).toEqual([]);
    });

    it('目标 pending 而只是在等（它要的在启动，启动后就提供）：它会提供的看包清单，照常列出依赖方', () => {
      const target = snap('@aalis/plugin-memory-vector', 'pending', {
        declares: ['semantic-memory'],
        requires: ['embedding'],
      });
      const upstream = snap('@aalis/plugin-embedding-ollama', 'activating', { declares: ['embedding'] });
      const dependent = snap('@aalis/plugin-recall', 'pending', { requires: ['semantic-memory'] });
      expect(dependentsOf(target.name, [target, upstream, dependent])).toEqual([dependent.name]);
    });

    it.each([
      ['disabled', 'active'],
      ['error', 'active'],
      ['active', 'error'],
    ] as const)('目标两个实例为 %s、%s：任一实例登记着就列出依赖方，与实例的先后无关', (first, second) => {
      const name = '@aalis/plugin-memory-sqlite';
      const instance = (state: PluginState, instanceId: string) => ({
        ...snap(name, state, { registers: state === 'active' ? ['memory'] : [], declares: ['memory'] }),
        instanceId,
      });
      const dependent = snap('@aalis/plugin-session-manager', 'active', { requires: ['memory'] });
      expect(dependentsOf(name, [instance(first, name), instance(second, `${name}:b`), dependent])).toEqual([
        dependent.name,
      ]);
    });
  });

  it('stripVersion：剥版本保 scope', () => {
    expect(stripVersion('@scope/foo@1.2.3')).toBe('@scope/foo');
    expect(stripVersion('@scope/foo')).toBe('@scope/foo'); // scope 的 @ 在下标 0，不当版本分隔
    expect(stripVersion('foo@1.2.3')).toBe('foo');
    expect(stripVersion('foo')).toBe('foo');
  });
});

describe('install（只有一条路径：写根依赖）', () => {
  const rootPkg = `${ROOT}/package.json`;

  it('走 npm install 写根依赖，不碰 packages/ 与 npm pack', async () => {
    const h = makeHarness({
      json: { [rootPkg]: { dependencies: { '@aalis/core': '^0.9.0' } } },
    });
    const r = await createPackageManager(h.deps).install('@scope/foo');
    expect(r.ok).toBe(true);
    const npm = h.execCalls.filter(c => c.cmd === 'npm' && c.args[0] !== 'view'); // view 是装前类型闸
    expect(npm).toHaveLength(1);
    expect(npm[0].args[0]).toBe('install'); // 不是 pack
    expect(npm[0].args).toContain('@scope/foo');
    expect(npm[0].args).toContain('--save');
    // 死目录路径的三件套一个都不该出现
    expect(h.execCalls.some(c => c.cmd === 'tar' || c.cmd === 'pnpm')).toBe(false);
  });

  // ── 装前类型闸：与卸载同一判据，只装插件与客户端 ──
  it.each([
    ['["aalis","aalis-core"]', '内核', '(core)', 'put in place by the scaffold'],
    ['["aalis","aalis-api"]', '服务契约', '(service contract)', 'put in place by the scaffold'],
    ['["aalis","aalis-util"]', '工具库', '(utility library)', 'put in place by the scaffold'],
    ['["odd","even"]', '非插件包', '(non-plugin package)', 'only installs packages with'],
    ['', '非插件包', '(non-plugin package)', 'only installs packages with'], // 包没有 keywords 字段时 npm view 什么都不输出
  ])('装前类型闸拒装 keywords=%s（%s），不跑 npm install；种类名与说明按读者语言', async (viewOut, label, en, hint) => {
    const h = makeHarness({ viewOut, json: { [rootPkg]: { dependencies: {} } } });
    const r = await createPackageManager(h.deps).install('@scope/foo');
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain(label);
    expect(isTextRef(r.message) && resolveText(r.message, ['en'])).toContain(`@scope/foo ${en} is not a plugin`);
    expect(isTextRef(r.message) && resolveText(r.message, ['en'])).toContain(hint);
    expect(h.execCalls.find(c => c.cmd === 'npm')?.args).toEqual(['view', '@scope/foo', 'keywords', '--json']);
    expect(h.execCalls.some(c => c.cmd === 'npm' && c.args[0] === 'install')).toBe(false);
  });

  it('装前类型闸：客户端包放行', async () => {
    const h = makeHarness({ viewOut: '["aalis","aalis-interface"]', json: { [rootPkg]: {} } });
    const r = await createPackageManager(h.deps).install('@scope/ui');
    expect(r.ok, toSource(r.message)).toBe(true);
    expect(h.execCalls.some(c => c.cmd === 'npm' && c.args[0] === 'install')).toBe(true);
  });

  it('装前类型闸：版本范围匹配到多个版本时逐版本判，任一版本不归市场即拒', async () => {
    // spec 是范围时 npm view 按版本给出二维数组
    const h = makeHarness({ viewOut: '[["aalis-plugin"],["aalis-api"]]', json: { [rootPkg]: {} } });
    const r = await createPackageManager(h.deps).install('foo@1');
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain('服务契约');
    expect(h.execCalls.some(c => c.cmd === 'npm' && c.args[0] === 'install')).toBe(false);
  });

  it('npm install 压掉 legacy-peer-deps（与更新预检同一护栏）', async () => {
    const h = makeHarness({ json: { [rootPkg]: {} } });
    expect((await createPackageManager(h.deps).install('@scope/foo')).ok).toBe(true);
    const install = h.execCalls.find(c => c.cmd === 'npm' && c.args[0] === 'install');
    expect(install?.env?.npm_config_legacy_peer_deps).toBe('false');
  });

  it('起 npm 的每一处（查安装源、看包类型、装、更新的预检与真装）都用 npmEnv 给的环境', async () => {
    const h = makeHarness({
      text: {
        [rootPkg]: '{"dependencies":{"foo":"^1.0.0"}}',
        [`${ROOT}/node_modules/foo/package.json`]: '{"name":"foo","version":"1.0.0"}',
      },
    });
    const pm = createPackageManager(h.deps);
    // 替身对 npm config 回空输出，查源本身失败：这里只看交给 npm 的环境
    await pm.registry().catch(() => {});
    await pm.install('@scope/foo');
    await pm.update([{ name: 'foo', version: '1.0.1' }]);
    const npm = h.execCalls.filter(c => c.cmd === 'npm');
    const kind = (args: string[]) => (args.includes('--dry-run') ? 'install --dry-run' : args[0]);
    expect(new Set(npm.map(c => kind(c.args)))).toEqual(new Set(['config', 'view', 'install', 'install --dry-run']));
    expect(npm.filter(c => c.env?.ZZ_NPM_ENV !== 'from-network').map(c => kind(c.args))).toEqual([]);
  });

  it('非法包名在**服务层**被拒，一次 npm 都不发', async () => {
    // 服务经 provide 公开，插件能绕过 HTTP 路由直接调——校验不能只放在路由上。
    // `foo@.` / `@a/b@..` 是 npm 的本地目录 spec，`--force` 是真实存在的可发布包名。
    for (const evil of ['--force', 'foo@.', '@a/b@..', '../../etc', '', 'a b']) {
      const h = makeHarness({ json: { [rootPkg]: { dependencies: {} } } });
      const r = await createPackageManager(h.deps).install(evil);
      expect(r.ok, evil).toBe(false);
      expect(toSource(r.message), evil).toContain('包名');
      expect(
        h.execCalls.some(c => c.cmd === 'npm'),
        evil,
      ).toBe(false);
    }
  });

  it('装与更新认同一套版本写法：带构建元数据（+）的版本两边都收，带路径与标志字符的两边都拒', async () => {
    for (const version of ['1.0.0+build.5', '1.0.0-beta.1', 'next']) {
      expect(validatePackageSpec(`@scope/foo@${version}`), version).toBeUndefined();
      expect(buildUpdateSpecs([{ name: '@scope/foo', version }]).error, version).toBeUndefined();
    }
    for (const version of ['.', '..', '-1.0.0', '1.0.0/x', '^1.0.0', '']) {
      expect(validatePackageSpec(`@scope/foo@${version}`), version).toBeDefined();
      expect(buildUpdateSpecs([{ name: '@scope/foo', version }]).error, version).toBeDefined();
    }
  });

  it('硬护栏：根依赖含 workspace: 协议时拒绝执行 npm install', async () => {
    // 这是把 pnpm 工作区搅坏的路径——npm 会写出 package-lock.json 与扁平 node_modules。
    const h = makeHarness({
      json: { [rootPkg]: { dependencies: { '@aalis/core': 'workspace:*' } } },
    });
    const r = await createPackageManager(h.deps).install('@scope/foo');
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain('workspace:');
    expect(h.execCalls.some(c => c.cmd === 'npm')).toBe(false); // 一次都不能发
  });

  it('目标未进注册表、且声明了 aalis-plugin → 显式失败（不再静默假成功）', async () => {
    const h = makeHarness({
      registered: [],
      json: {
        [rootPkg]: {},
        [`${ROOT}/node_modules/@scope/foo/package.json`]: { keywords: ['aalis', 'aalis-plugin'] },
      },
    });
    const r = await createPackageManager(h.deps).install('@scope/foo@1.2.3');
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain('未被加载');
  });

  it('目标未进注册表、但本就不是插件（如 aalis-interface）→ 正常成功', async () => {
    const h = makeHarness({
      registered: [],
      json: {
        [rootPkg]: {},
        [`${ROOT}/node_modules/@scope/ui/package.json`]: { keywords: ['aalis', 'aalis-interface'] },
      },
    });
    const r = await createPackageManager(h.deps).install('@scope/ui');
    expect(r.ok).toBe(true);
    expect(toSource(r.message)).toContain('非插件包');
    expect(r.plugin, '不进插件列表的包没有插件可指').toBeUndefined();
  });

  it('本就不是插件的包：注册表里有宿主直接登记的同名插件，照样报非插件包，不指向那个插件', async () => {
    const h = makeHarness({
      registered: ['@scope/ui'],
      json: {
        [rootPkg]: {},
        [`${ROOT}/node_modules/@scope/ui/package.json`]: { keywords: ['aalis', 'aalis-interface'] },
      },
    });
    h.deps.loaded = () => false;
    const r = await createPackageManager(h.deps).install('@scope/ui');
    expect(r.ok).toBe(true);
    expect(toSource(r.message)).toContain('非插件包');
    expect(r.plugin).toBeUndefined();
  });

  // ── 判据必须是「目标自身是否就位」，不能是 rescan 的返回值 ──
  // rescan 返回的是本次扫描**新加载的全部**插件（core 对已注册者直接跳过），与本次目标无对应。
  // 下面两条是实测复现过的误判，用测试钉住。

  it('重装已注册的插件：rescan 恒为空，但目标在注册表里 → 成功（旧判据必然误报失败）', async () => {
    const h = makeHarness({
      rescan: [], // core 跳过已注册者
      registered: ['@scope/foo'], // 但它确实在跑
      json: { [rootPkg]: {} },
    });
    const r = await createPackageManager(h.deps).install('@scope/foo@0.9.1');
    expect(r.ok).toBe(true);
    expect(toSource(r.message)).toContain('@scope/foo');
  });

  it('并发安装：不把别人的结果算作自己的（旧判据会谎报装了 B）', async () => {
    const h = makeHarness({
      rescan: ['@scope/foo', '@other/bar'], // 并发时 rescan 把两个都捞了
      registered: ['@scope/foo', '@other/bar'],
      json: { [rootPkg]: {} },
    });
    const r = await createPackageManager(h.deps).install('@scope/foo');
    expect(r.ok).toBe(true);
    expect(toSource(r.message)).toContain('@scope/foo');
    expect(toSource(r.message)).not.toContain('@other/bar'); // 只报自己的
  });

  it('npm install 失败 → 返回失败而非抛出', async () => {
    const h = makeHarness({ failOn: 'npm', json: { [rootPkg]: {} } });
    const r = await createPackageManager(h.deps).install('@scope/foo');
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain('npm');
  });

  /** 一条状态：error 给了就是失败了，原值是以它为消息的 Error */
  const entry = (instanceId: string, state: PluginState, error?: string) => ({
    name: '@scope/foo',
    instanceId,
    state,
    failure: error === undefined ? undefined : new Error(error),
    uses: [],
  });

  it.each(['@scope/foo', '@scope/foo:extra'])('卸载返回后 %s 还在关闭时拒绝重装，关完才写入根依赖', async id => {
    const name = '@scope/foo';
    const { deps, files } = makeHarness({
      json: {
        [rootPkg]: { dependencies: { [name]: '1.0.0' } },
        [`${ROOT}/node_modules/${name}/package.json`]: { name, version: '1.0.0', keywords: ['aalis-plugin'] },
      },
    });
    const { app, store } = hostedApp();
    const gate = deferred();
    const discovery = createPluginDiscovery(
      app,
      {
        discover: async () => [{ name, source: 'fixture' }],
        load: async () =>
          definePlugin({
            name,
            uses: { lifecycle },
            apply(caps) {
              if (caps.lifecycle.use.id === id) caps.lifecycle.use.onDispose(() => gate.promise);
            },
          }),
      },
      store,
      NO_CONFIG_SYNC,
    );
    deps.pluginStatus = () => app.plugins.getStatus();
    deps.loaded = discovery.loaded;
    deps.rescanPlugins = discovery.rescan;
    deps.unloadPlugin = key => {
      app.plugins.unload(key);
    };
    try {
      await discovery.loadAll();
      if (id !== name) await app.plugins.register(app.plugins.getPlugin(name)!.definition, {}, id);
      const manager = createPackageManager(deps);
      expect((await manager.uninstall(name)).ok).toBe(true);
      expect(app.plugins.getPlugin(id)?.state).toBe('deactivating');
      const result = await manager.install(`${name}@1.0.0`);
      expect(result.ok).toBe(false);
      expect(toSource(result.message)).toMatch(/上一次卸载.*还没关完.*稍后再装/);
      expect(JSON.parse(files.get(rootPkg)!).dependencies).toEqual({});
      gate.resolve();
      await pluginsSettled(app);
      expect((await manager.install(name)).ok).toBe(true);
      expect(discovery.loaded(name)).toBe(true);
    } finally {
      gate.resolve();
      await app.stop();
    }
  });

  it('目标已进注册表、但主实例激活失败 → 仍回 ok（包已装上），message 按实际状态说明原因', async () => {
    const h = makeHarness({ registered: ['@scope/foo'], json: { [rootPkg]: {} } });
    h.deps.pluginStatus = () => [entry('@scope/foo', 'error', '缺少配置项 apiKey')];
    expect(toSource(await createPackageManager(h.deps).install('@scope/foo'))).toEqual({
      ok: true,
      message: '已安装 @scope/foo，但激活失败，已转为 error 态（缺少配置项 apiKey）',
      plugin: '@scope/foo',
    });

    // 只看主实例：同名的后缀实例出错不算这次安装的结果。上一次已装上 1.0.0，这次重装这一版
    h.deps.pluginStatus = () => [entry('@scope/foo:b', 'error', '坏配置'), entry('@scope/foo', 'active')];
    expect(toSource(await createPackageManager(h.deps).install('@scope/foo@1.0.0'))).toEqual({
      ok: true,
      message: '已安装并加载：@scope/foo',
      plugin: '@scope/foo',
    });
  });

  it('主实例激活失败的原因与插件页同一说法：内核自己抛的也有说明，英文读者看到英文', async () => {
    const h = makeHarness({ registered: ['@scope/foo'], json: { [rootPkg]: {} } });
    let failure: unknown;
    try {
      defineService(' ');
    } catch (error) {
      failure = error;
    }
    h.deps.pluginStatus = () => [{ ...entry('@scope/foo', 'error'), failure }];
    const r = await createPackageManager(h.deps).install('@scope/foo');
    expect(toSource(r.message)).toBe('已安装 @scope/foo，但激活失败，已转为 error 态（服务 name 不能为空）');
    expect(isTextRef(r.message) && resolveText(r.message, ['en'])).toBe(
      'Installed @scope/foo, but activation failed and it is now in the error state (The service name must not be empty)',
    );
  });

  it('主实例状态在 rescan 返回之后读；初始化失败、还在回滚的照失败说明写；读到仍在激活、正在关或在等依赖的，如实说明尚未激活', async () => {
    const h = makeHarness({ registered: ['@scope/foo'], json: { [rootPkg]: {} } });
    // rescan 等新登记的这一次初始化落定才返回：返回之前主实例是 pending；初始化失败的，返回时回滚可能还没做完，状态是
    // deactivating，失败说明已经有了
    let settled = false;
    h.deps.rescanPlugins = async () => {
      settled = true;
      return ['@scope/foo'];
    };
    h.deps.pluginStatus = () => [
      settled ? entry('@scope/foo', 'deactivating', '缺少配置项 apiKey') : entry('@scope/foo', 'pending'),
    ];
    expect(toSource(await createPackageManager(h.deps).install('@scope/foo'))).toEqual({
      ok: true,
      message: '已安装 @scope/foo，但激活失败，已转为 error 态（缺少配置项 apiKey）',
      plugin: '@scope/foo',
    });

    for (const [state, message] of [
      ['activating', '已安装 @scope/foo，仍在激活，结果以插件列表为准'],
      ['deactivating', '已安装 @scope/foo，仍在激活，结果以插件列表为准'],
      ['pending', '已安装 @scope/foo，尚未激活，正在等待 required 依赖满足'],
    ] as const) {
      settled = false;
      h.deps.pluginStatus = () => [entry('@scope/foo', settled ? state : 'pending')];
      // 上一次已装上 1.0.0，这次重装这一版
      expect(toSource(await createPackageManager(h.deps).install('@scope/foo@1.0.0'))).toEqual({
        ok: true,
        message,
        plugin: '@scope/foo',
      });
    }
  });

  // 配置文档里留着这个包的停用标记时（例如上次卸载时没落盘），扫描带着停用登记它
  it('主实例以停用态登记：回执写它处于停用状态，不写已加载', async () => {
    const h = makeHarness({ registered: ['@scope/foo'], json: { [rootPkg]: {} } });
    h.deps.pluginStatus = () => [entry('@scope/foo', 'disabled')];
    expect(toSource(await createPackageManager(h.deps).install('@scope/foo'))).toEqual({
      ok: true,
      message: '已安装 @scope/foo，但它处于停用状态，启用后才会激活',
      plugin: '@scope/foo',
    });
  });
});

// ════════════════════════════════════════════════════════════
// npm 失败：回执只写认出的原因与修法（市场把它显示在提示里），npm 的整段输出记进日志
// ════════════════════════════════════════════════════════════

const NETWORK_DOWN = [
  'npm error code ENOTFOUND',
  'npm error syscall getaddrinfo',
  'npm error errno ENOTFOUND',
  'npm error network request to https://registry.npmjs.org/@scope%2ffoo failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org',
  'npm error A complete log of this run can be found in: /home/u/.npm/_logs/2026-10-09T00_00_00_000Z-debug-0.log',
].join('\n');
const NETWORK_FIX = '检查网络与代理后重试；默认源不通时在终端执行 npm config set registry <源地址> 换一个源';
const NETWORK_REASON = `连不上 npm 源（ENOTFOUND）：${NETWORK_FIX}`;

const LOCKED_REASON =
  '换不了（EBUSY）：它正被占用，或者运行本应用的用户没有权限改。Windows 上多半是本应用自己加载着它：先停下本应用，打开终端，在安装目录里用 npm 装或卸，再启动；还不行就看杀毒软件或别的程序是不是占着它';

describe('npm 失败的回执：写认出的原因与修法，整段输出进日志', () => {
  const rootPkg = `${ROOT}/package.json`;

  it.each([
    ['npm error code ENOSPC\nnpm error syscall write', '磁盘空间不够（ENOSPC）：腾出空间后重试'],
    [
      'npm error code EACCES\nnpm error syscall mkdir\nnpm error path /abs/node_modules/foo',
      '没有写入权限（EACCES）：把项目目录与 npm 的缓存目录（npm config get cache 查看）改回运行本应用的用户所有后重试，不要用 sudo',
    ],
    [
      // Windows 上要换的 .node 文件正被运行中的实例加载着；npm 在这几行之后还会建议以管理员身份重试
      'npm error code EPERM\nnpm error syscall unlink\nnpm error path C:\\a b\\node_modules\\puppeteer\nnpm error If you believe this might be a permissions issue',
      `C:\\a b\\node_modules\\puppeteer ${LOCKED_REASON.replace('EBUSY', 'EPERM')}`,
    ],
    ['npm error code EBUSY\nnpm error syscall rename', `安装目录里有一个文件 ${LOCKED_REASON}`],
    [
      // 没装成、收尾时删不掉临时目录的告警里也有 EPERM，原因不在它
      'npm error code E404\nnpm warn cleanup [Error: EPERM: operation not permitted, rmdir]',
      '源上没有这个包或这个版本（E404）：核对包名与版本；用的是镜像源时它可能还没同步，稍后重试',
    ],
    [
      'npm error code EBADPLATFORM\nnpm error notsup Unsupported platform for @lancedb/lancedb-darwin-x64@0.27.1: wanted {"os":"darwin","cpu":"x64"}',
      '依赖 @lancedb/lancedb-darwin-x64 不支持这台机器的系统或 CPU 架构（EBADPLATFORM），这个插件在这里无法安装',
    ],
    [
      'npm error code EBADPLATFORM\nnpm error notsup Unsupported platform',
      '有一个依赖不支持这台机器的系统或 CPU 架构（EBADPLATFORM），这个插件在这里无法安装',
    ],
    [
      'npm error code ERESOLVE\nnpm error peer react@"^19.0.0" from react-dom@19.0.0',
      'peer 依赖冲突（市场安装不沿用 .npmrc 里的 legacy-peer-deps）：code ERESOLVE；peer react@"^19.0.0" from react-dom@19.0.0',
    ],
    [
      'npm error path /abs/node_modules/puppeteer\nnpm error command failed\nnpm error Error: Failed to set up chrome v130.0.6723.58!',
      '下载浏览器失败：这个插件装的时候要下载 Chrome。把镜像地址（环境变量 PUPPETEER_CHROME_DOWNLOAD_BASE_URL）设进启动本应用的环境，重新启动本应用后再装（应用内的重启沿用原来的环境变量）',
    ],
    [
      'npm error path /abs/node_modules/zz-native-addon\nnpm error command failed\nnpm error gyp ERR! stack Error: not found: make',
      '原生模块 zz-native-addon 编译失败：本机缺 C/C++ 编译工具。macOS 执行 xcode-select --install；Linux 装 build-essential 与 python3；Windows 装 Visual Studio 的「使用 C++ 的桌面开发」，装好后重试',
    ],
    [
      'npm error path C:\\Users\\First Last\\aalis\\node_modules\\@scope\\native\nnpm error command failed\nnpm error gyp ERR! find VS',
      '原生模块 @scope/native 编译失败：本机缺 C/C++ 编译工具。macOS 执行 xcode-select --install；Linux 装 build-essential 与 python3；Windows 装 Visual Studio 的「使用 C++ 的桌面开发」，装好后重试',
    ],
    [
      'npm error command failed\nnpm error gyp ERR! stack Error: not found: make',
      '有一个原生模块编译失败：本机缺 C/C++ 编译工具。macOS 执行 xcode-select --install；Linux 装 build-essential 与 python3；Windows 装 Visual Studio 的「使用 C++ 的桌面开发」，装好后重试',
    ],
    [
      'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@scope%2fnope - Not found',
      '源上没有这个包或这个版本（E404）：核对包名与版本；用的是镜像源时它可能还没同步，稍后重试',
    ],
    [
      'npm error code ETARGET\nnpm error notarget No matching version found for foo@9.9.9.',
      '源上没有这个包或这个版本（ETARGET）：核对包名与版本；用的是镜像源时它可能还没同步，稍后重试',
    ],
    [NETWORK_DOWN, NETWORK_REASON],
    [
      // 告警里点到编译用的包，出错的是网络
      `npm warn deprecated prebuild-install@7.1.3: No longer maintained.\n${NETWORK_DOWN}`,
      NETWORK_REASON,
    ],
    ['npm error code ETIMEDOUT\nnpm error errno ETIMEDOUT', NETWORK_REASON.replace('ENOTFOUND', 'ETIMEDOUT')],
    ['npm error code ECONNRESET', NETWORK_REASON.replace('ENOTFOUND', 'ECONNRESET')],
    [
      'npm error code FETCH_ERROR\nnpm error errno FETCH_ERROR\nnpm error network timeout at: https://registry.npmjs.org/foo',
      NETWORK_REASON.replace('ENOTFOUND', 'FETCH_ERROR'),
    ],
  ])('认出的类别 %#', (output, reason) => {
    expect(toSource(describeNpmFailure(output))).toBe(reason);
  });

  it('认不出的写 npm 最后一条报错，并指向日志与排障页', () => {
    const output = [
      'npm warn deprecated foo@1.0.0: old',
      'npm error code EUNKNOWNTHING',
      '  npm error   something odd happened  ',
      'npm error A complete log of this run can be found in: /home/u/.npm/_logs/x-debug-0.log',
    ].join('\n');
    expect(toSource(describeNpmFailure(output))).toBe(
      'npm 出错：something odd happened。完整输出在日志里，常见原因与修法见 https://aalis.acenyan.com/guide/troubleshooting',
    );
  });

  it('install：装前类型闸连不上源 → 回执是认出的原因，不带整段输出；整段输出进日志', async () => {
    const errors: string[] = [];
    const h = makeHarness({ failView: NETWORK_DOWN, errors, json: { [rootPkg]: {} } });
    const r = await createPackageManager(h.deps).install('@scope/foo');
    expect(toSource(r)).toEqual({ ok: false, message: NETWORK_REASON });
    expect(errors.join('\n')).toContain('npm error A complete log of this run');
    expect(h.execCalls.some(c => c.cmd === 'npm' && c.args[0] === 'install')).toBe(false);
  });

  it('install：npm install 失败 → 同上', async () => {
    const errors: string[] = [];
    const h = makeHarness({ failOn: 'npm', failStderr: NETWORK_DOWN, errors, json: { [rootPkg]: {} } });
    const r = await createPackageManager(h.deps).install('@scope/foo');
    expect(toSource(r)).toEqual({ ok: false, message: NETWORK_REASON });
    expect(errors.join('\n')).toContain('npm error A complete log of this run');
  });

  it.each([
    [
      'npm warn deprecated inflight@1.0.6: This module is not supported\n',
      '退出码 null (signal SIGKILL)',
      'npm warn deprecated inflight@1.0.6: This module is not supported\n退出码 null (signal SIGKILL)',
    ],
    ['', 'execFile npm 退出码 null (signal SIGKILL):', 'execFile npm 退出码 null (signal SIGKILL):'],
  ])('install：npm 跑了 5 分钟、没到时限就被信号终止，stderr 为 %j 时，回执与日志写出退出码与信号，不拿告警当原因', async (stderr, status, logged) => {
    const passed = AbortSignal.abort();
    const spy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(ms => (ms <= 300_000 ? passed : new AbortController().signal));
    onTestFinished(() => spy.mockRestore());
    const errors: string[] = [];
    const h = makeHarness({ errors, json: { [rootPkg]: {} } });
    const execute = h.deps.proc.execFile;
    h.deps.proc.execFile = async (cmd, args, o) => {
      if (cmd !== 'npm' || args[0] !== 'install') return execute(cmd, args, o);
      const err = new Error(`execFile npm 退出码 null (signal SIGKILL): ${stderr}`) as Error & { result?: ExecResult };
      err.result = { stdout: '', stderr, code: null, signal: 'SIGKILL' };
      throw err;
    };
    const r = await createPackageManager(h.deps).install('@scope/foo');
    expect(toSource(r)).toEqual({
      ok: false,
      message: `npm 出错：${status}。完整输出在日志里，常见原因与修法见 https://aalis.acenyan.com/guide/troubleshooting`,
    });
    expect(errors.join('\n')).toContain(logged);
  });

  it('uninstall：npm uninstall 失败 → 回执写原因，插件不卸下', async () => {
    const errors: string[] = [];
    const h = makeHarness({
      failOn: 'npm',
      failStderr: 'npm error code EACCES\nnpm error syscall rename',
      errors,
      json: {
        [`${ROOT}/node_modules/@scope/foo/package.json`]: { name: '@scope/foo', keywords: ['aalis', 'aalis-plugin'] },
        [rootPkg]: { dependencies: { '@scope/foo': '^1.0.0' } },
      },
    });
    const r = await createPackageManager(h.deps).uninstall('@scope/foo');
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toMatch(/^没有写入权限（EACCES）：/);
    expect(errors.join('\n')).toContain('npm error syscall rename');
    expect(h.deps.unloadPlugin).not.toHaveBeenCalled();
  });

  const updateText = {
    [`${ROOT}/package.json`]: '{"dependencies":{"foo":"^1.0.0"}}',
    [`${ROOT}/node_modules/foo/package.json`]: '{"name":"foo","version":"1.0.0","keywords":["aalis-plugin"]}',
  };

  it.each([
    ['npm error code ENOSPC\nnpm error nospc ENOSPC: no space left on device, write', '磁盘空间不够'],
    [NETWORK_DOWN, NETWORK_REASON],
    ['npm error code EOTHER\nnpm error broken package', 'npm 出错：broken package'],
    ['npm error no code', 'npm 出错：no code'],
  ])('预检按失败码报告原因，peer 警告不算冲突，错误为 %s', async (error, reason) => {
    const failStderr = `npm warn ERESOLVE overriding peer dependency\n${error}`;
    const h = makeHarness({ failOn: 'npm', failStderr, text: updateText });
    const r = await createPackageManager(h.deps).update([{ name: 'foo', version: '1.0.1' }]);
    expect(toSource(r)).toEqual({ ok: false, message: expect.stringContaining(`依赖预检没跑成：${reason}`) });
  });

  it.each([
    [undefined, `读不到根 package.json：${ROOT}/package.json`],
    ['{ 不是 JSON', '以下包不在根依赖中'],
  ])('update：根 package.json 为 %j 时不跑 npm，写明原因', async (text, reason) => {
    const h = makeHarness({ text: text === undefined ? {} : { [`${ROOT}/package.json`]: text } });
    const r = await createPackageManager(h.deps).update([{ name: 'foo', version: '1.0.1' }]);
    expect(toSource(r)).toEqual({ ok: false, message: expect.stringContaining(reason) });
    expect(h.execCalls.some(c => c.cmd === 'npm')).toBe(false);
  });

  it('update：预检遇到不是 peer 冲突的失败（连不上源）→ 写原因，不说「预检未通过」', async () => {
    const h = makeHarness({ failOn: 'npm', failStderr: NETWORK_DOWN, text: updateText });
    const r = await createPackageManager(h.deps).update([{ name: 'foo', version: '1.0.1' }]);
    expect(toSource(r)).toEqual({ ok: false, message: `依赖预检没跑成：${NETWORK_REASON}` });
    expect(h.deps.restartApp).not.toHaveBeenCalled();
  });

  it('update：真装失败 → 工程未重启，回执写原因', async () => {
    const h = makeHarness({ text: updateText });
    let installs = 0;
    const execFile = h.deps.proc.execFile;
    h.deps.proc.execFile = vi.fn(async (cmd: string, args: readonly string[], o?: never) => {
      // 预检（--dry-run）放行，真装那一次连不上源
      if (cmd === 'npm' && args[0] === 'install' && !args.includes('--dry-run') && installs++ === 0) {
        const err = new Error('npm install 失败') as Error & { result?: ExecResult };
        err.result = { stdout: '', stderr: NETWORK_DOWN, code: 1 } as ExecResult;
        throw err;
      }
      return execFile(cmd, args, o);
    }) as never;
    const r = await createPackageManager(h.deps).update([{ name: 'foo', version: '1.0.1' }]);
    expect(toSource(r)).toEqual({
      ok: false,
      message: `安装失败（工程未重启，按原因处理后可以重试）：${NETWORK_REASON}`,
    });
    expect(h.deps.restartApp).not.toHaveBeenCalled();
  });

  type Manager = ReturnType<typeof createPackageManager>;
  it.each<[string, string, number, string, (pm: Manager) => ReturnType<Manager['install']>]>([
    ['install 查类型的 npm view', 'view', 2, '', pm => pm.install('bar')],
    ['install', 'install', 10, '', pm => pm.install('bar')],
    ['uninstall', 'uninstall', 10, '', pm => pm.uninstall('foo')],
    ['update 的预检', '--dry-run', 10, '依赖预检没跑成：', pm => pm.update([{ name: 'foo', version: '1.0.1' }])],
    [
      'update 的安装',
      '--save',
      10,
      '安装失败（工程未重启，按原因处理后可以重试）：',
      pm => pm.update([{ name: 'foo', version: '1.0.1' }]),
    ],
  ])('%s：npm 到了时限还没做完 → 回执写等了几分钟、已停下与连不上源的修法，不拿它的告警当原因；退出码与信号进日志', async (_where, arg, minutes, prefix, run) => {
    const errors: string[] = [];
    const h = makeHarness({ errors, text: updateText });
    // 参数里有 arg 的那条 npm 由真的进程服务启动，打一行告警后不退出；时限按千分之一算
    const limit = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => limit(ms / 1000));
    onTestFinished(() => spy.mockRestore());
    const processes = new LocalProcessService({} as never);
    const execute = h.deps.proc.execFile;
    const stalled = "echo 'npm warn deprecated prebuild-install@7.1.3: No longer maintained' >&2; exec /bin/sleep 30";
    h.deps.proc.execFile = (cmd, args, o = {}) =>
      cmd === 'npm' && args.includes(arg)
        ? processes.execFile('/bin/sh', ['-c', stalled], { ...o, cwd: tmpdir(), timeout: (o.timeout ?? 0) / 1000 })
        : execute(cmd, args, o);
    const r = await run(createPackageManager(h.deps));
    expect(toSource(r)).toEqual({
      ok: false,
      message: `${prefix}等了 ${minutes} 分钟还没做完，已停下：${NETWORK_FIX}`,
    });
    expect(resolveText(r.message as TextRef, ['en'])).toContain(
      `Not finished after ${minutes} minutes, so it was stopped: check `,
    );
    expect(errors.join('\n')).toContain('退出码 null (signal SIGKILL)');
  });
});

describe('update — 参数校验（纯函数）', () => {
  it('产出 name@version spec，保序', () => {
    const r = buildUpdateSpecs([
      { name: '@aalis/core', version: '0.9.2' },
      { name: 'foo', version: '1.0.0-beta.1' },
    ]);
    expect(r.specs).toEqual(['@aalis/core@0.9.2', 'foo@1.0.0-beta.1']);
  });

  it('拒绝空批次', () => {
    expect(toSource(buildUpdateSpecs([]).error)).toContain('未指定');
  });

  it('拒绝会被 npm 当标志或目录 spec 的名字与版本', () => {
    // npm 把 `-` 开头当命令行标志，把 `.` / `..` 当本地目录 spec（能触发宿主 prepack 脚本）
    for (const bad of ['--force', '.', '..', './x', 'a b', 'a;rm -rf /', '', '@scope/']) {
      expect(toSource(buildUpdateSpecs([{ name: bad, version: '1.0.0' }]).error), bad).toContain('非法包名');
    }
    for (const bad of ['-1.0.0', '.', '../x', '1.0.0 && x', '']) {
      expect(toSource(buildUpdateSpecs([{ name: 'foo', version: bad }]).error), bad).toContain('非法版本号');
    }
  });

  it('拒绝同一包被指定多次（npm 会静默取最后一个）', () => {
    expect(
      toSource(
        buildUpdateSpecs([
          { name: 'foo', version: '1.0.0' },
          { name: 'foo', version: '2.0.0' },
        ]).error,
      ),
    ).toContain('多次');
  });

  // ── 退出码不够用 ──
  // 实测 npm 10.9.2：「改一个已被别人 peer 依赖的包的版本」（正是更新 core 的形状）
  // 只打 warn 且 exit 0，--strict-peer-deps 也不生效。必须再查 dry-run 的输出。
  it('findUnmetPeers 从 exit 0 的 dry-run 输出里揪出与目标相关的未满足 peer', () => {
    const out = [
      'npm warn Could not resolve dependency:',
      'npm warn peer react@"^18.3.1" from react-dom@18.3.1',
      'npm warn node_modules/react-dom',
      'change react 18.3.1 => 17.0.2',
    ].join('\n');
    expect(toSource(findUnmetPeers(out, ['react']))).toEqual(['react-dom@18.3.1 需要 react@^18.3.1']);
  });

  it('findUnmetPeers 只认与本次目标相关的：工程里原有的无关未满足 peer 不该阻断更新', () => {
    const out = 'npm warn peer other-lib@"^1.0.0" from someone@2.0.0';
    expect(toSource(findUnmetPeers(out, ['react']))).toEqual([]);
  });

  it('findUnmetPeers 去重（npm 会在不同上下文重复打印同一条）', () => {
    const out = [
      'npm warn peer react@"^18.3.1" from react-dom@18.3.1',
      'npm warn peer react@"^18.3.1" from react-dom@18.3.1',
    ].join('\n');
    expect(toSource(findUnmetPeers(out, ['react']))).toHaveLength(1);
  });

  it('findUnmetPeers 对无 peer 行的正常输出返回空', () => {
    expect(toSource(findUnmetPeers('added 1 package in 200ms', ['react']))).toEqual([]);
    expect(toSource(findUnmetPeers('', ['react']))).toEqual([]);
  });

  it('extractPeerConflicts 保留根项目的声明行与完整报告路径，看得出冲突由哪条根依赖引起', () => {
    // npm 10 的 ERESOLVE 输出（节选）
    const out = [
      'npm error code ERESOLVE',
      'npm error ERESOLVE unable to resolve dependency tree',
      'npm error',
      'npm error Found: @aalis/core@0.9.0',
      'npm error node_modules/@aalis/core',
      'npm error   @aalis/core@"^0.9.0" from the root project',
      'npm error',
      'npm error Could not resolve dependency:',
      'npm error peer @aalis/core@">=0.10.0 <1.0.0" from @aalis/plugin-x@0.3.0',
      'npm error node_modules/@aalis/plugin-x',
      'npm error   @aalis/plugin-x@"*" from the root project',
      'npm error For a full report see:',
      'npm error /home/user/.npm/_logs/2026-01-01T00_00_00_000Z-eresolve-report.txt',
    ].join('\n');
    const c = extractPeerConflicts(out);
    expect(c).toContain('@aalis/core@"^0.9.0" from the root project');
    expect(c).toContain('@aalis/plugin-x@"*" from the root project');
    expect(c).toContain('/home/user/.npm/_logs/2026-01-01T00_00_00_000Z-eresolve-report.txt');
  });

  it('extractPeerConflicts 摘出要点并剥掉 npm 前缀', () => {
    const out = [
      'npm ERR! code ERESOLVE',
      'npm ERR! ERESOLVE could not resolve',
      'npm ERR! Found: @aalis/core@0.9.0',
      'npm ERR! Conflicting peer dependency: @aalis/core@0.10.0',
      'npm ERR! 无关噪声',
    ].join('\n');
    const c = extractPeerConflicts(out);
    expect(c).toContain('Found: @aalis/core@0.9.0');
    expect(c.some(l => l.includes('Conflicting peer'))).toBe(true);
    expect(c.some(l => l.startsWith('npm ERR!'))).toBe(false);
  });
});

describe('update — 流程', () => {
  const rootPkgPath = `${ROOT}/package.json`;
  const lockPath = `${ROOT}/package-lock.json`;
  const shrinkwrap = `${ROOT}/npm-shrinkwrap.json`;
  /** 已装版本从 `node_modules/<name>/package.json` 读——降级守卫与回滚钉版本都依赖这一路。 */
  const installedAt = (name: string, version: string) => ({
    [`${ROOT}/node_modules/${name}/package.json`]: JSON.stringify({ name, version }),
  });
  const okHarness = (extra: Record<string, unknown> = {}) =>
    makeHarness({
      text: {
        [rootPkgPath]: '{"dependencies":{"@aalis/core":"^0.9.0"}}',
        [lockPath]: '{"lockfileVersion":3}',
        ...installedAt('@aalis/core', '0.9.0'),
      },
      ...extra,
    });

  it.each([
    ['锁文件报 I/O 错误', lockPath, 'EIO'],
    ['package.json 没了', rootPkgPath, 'ENOENT'],
  ])('预检复制文件出错（%s）：停止，不在副本上继续解析', async (_, path, code) => {
    const { deps, execCalls } = okHarness();
    const { copyFile } = deps.fs;
    deps.fs.copyFile = async (from, to) => {
      if (from === path) throw fsError(code);
      await copyFile(from, to);
    };
    const result = await createPackageManager(deps).update([{ name: '@aalis/core', version: '0.9.1' }]);
    expect(toSource(result.message)).toContain(code);
    expect(execCalls.some(c => c.cmd === 'npm')).toBe(false);
  });

  it('预检在副本目录里跑，真装在项目根——live tree 不被 --dry-run 触碰', async () => {
    const restarts: Array<{
      reason: string;
      restore: Array<{ path: string; content: string }>;
      postRestore?: { cmd: string; args: string[]; env?: Record<string, string | undefined> };
    }> = [];
    const h = okHarness({ restarts });
    const original = '{"lockfileVersion":3,"name":"demo"}\n';
    h.files.set(shrinkwrap, original);
    const r = await createPackageManager(h.deps).update([{ name: '@aalis/core', version: '0.9.2' }]);
    expect(r.ok).toBe(true);
    expect(r.restarting).toBe(true);
    const npm = h.execCalls.filter(c => c.cmd === 'npm');
    expect(npm).toHaveLength(2);
    expect(npm[0].args).toContain('--dry-run'); // 先预检
    expect(npm[1].args).toContain('--save');
    expect(npm[1].args).not.toContain('--dry-run'); // 再真装
    expect(h.steps.slice(0, h.steps.indexOf(['npm', ...npm[0].args].join(' ')))).toEqual([
      `copyFile ${rootPkgPath} /tmp/fake-preflight/package.json`,
      `copyFile ${lockPath} /tmp/fake-preflight/package-lock.json`,
      `copyFile ${shrinkwrap} /tmp/fake-preflight/npm-shrinkwrap.json`,
    ]);
    // --strict-peer-deps 已删：实测在副本里带不带都 exit 0，留着只会让人误以为有额外保障
    for (const call of npm) expect(call.args).not.toContain('--strict-peer-deps');
    // 回滚凭据带上 package.json 与 lockfile —— 只回退其一会得到「声明旧版、锁定新版」
    expect(restarts).toHaveLength(1);
    expect(restarts[0].restore.map(f => f.path)).toEqual([rootPkgPath, lockPath, shrinkwrap]);
    expect(restarts[0].restore[2].content).toBe(original);
    expect(restarts[0].restore[0].content).toContain('@aalis/core');
    // postRestore 必须钉**精确旧版**。裸 `npm install` 只能按还原后的 package.json 重解析，
    // 而 `^0.9.0` 覆盖刚崩掉的 0.9.2 —— npm 会把它原样装回来，回滚成为一句谎话。
    expect(restarts[0].postRestore?.args).toContain('@aalis/core@0.9.0');
    expect(restarts[0].postRestore?.args).toContain('--no-save'); // 别让 npm 把声明改写成 ^0.9.0
    // 装回旧版的 npm 与市场自己起的走同一个网络出口
    expect(restarts[0].postRestore?.env).toEqual(h.deps.npmEnv());
  });

  it('拒绝降级：目标版本不高于本地已装版本（registry 的 latest 可能被回滚 tag 到旧版）', async () => {
    const h = okHarness();
    const r = await createPackageManager(h.deps).update([{ name: '@aalis/core', version: '0.8.0' }]);
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain('降级');
    expect(h.execCalls.some(c => c.cmd === 'npm')).toBe(false); // 一次 npm 都不发
  });

  it('拒绝同版本重装：字符串不等判据会放行，版本序判据不会', async () => {
    const h = okHarness();
    const r = await createPackageManager(h.deps).update([{ name: '@aalis/core', version: '0.9.0' }]);
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain('降级');
  });

  it('读不到本地已装版本 → 拒绝（无从判断方向就不动）', async () => {
    const h = makeHarness({
      text: { [rootPkgPath]: '{"dependencies":{"@aalis/core":"^0.9.0"}}' }, // 无 node_modules 记录
    });
    const r = await createPackageManager(h.deps).update([{ name: '@aalis/core', version: '0.9.2' }]);
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain('未知');
    expect(h.execCalls.some(c => c.cmd === 'npm')).toBe(false);
  });

  it('无 lockfile 时把 lockfile 标记为「更新前不存在」（回滚要删而非写空）', async () => {
    const restarts: Array<{
      reason: string;
      restore: Array<{ path: string; content: string; deleteIfEmpty?: boolean }>;
    }> = [];
    const h = makeHarness({
      text: { [rootPkgPath]: '{"dependencies":{"foo":"^1.0.0"}}', ...installedAt('foo', '1.0.0') },
      restarts,
    });
    const r = await createPackageManager(h.deps).update([{ name: 'foo', version: '1.1.0' }]);
    expect(r.ok).toBe(true);
    expect([...h.files.keys()].filter(path => path.startsWith('/tmp/fake-preflight/'))).toEqual([
      '/tmp/fake-preflight/package.json',
    ]);
    const lock = restarts[0].restore.find(f => f.path === lockPath);
    // 留着这个 npm 新建的 lockfile 会让 postRestore 判定 up-to-date，把回滚变成谎话
    expect(lock?.deleteIfEmpty).toBe(true);
  });

  it('拒绝更新传递依赖：npm 会提升进根依赖并留下嵌套第二份（两份 declare module 撞 TS2717）', async () => {
    // 闸在服务层而非路由——服务经 provide 公开，插件能绕过前端直接调
    const h = makeHarness({
      text: { [rootPkgPath]: '{"dependencies":{"@aalis/plugin-agent":"^0.9.0"}}' },
    });
    const r = await createPackageManager(h.deps).update([{ name: '@aalis/schema-message', version: '0.6.0' }]);
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain('第二份副本');
    expect(h.execCalls.some(c => c.cmd === 'npm')).toBe(false); // 一次 npm 都不发
  });

  it('拒绝更新非 registry 来源（file:/git 等）', async () => {
    for (const spec of ['file:../local', 'link:../x', 'github:user/repo', 'https://example.com/a.tgz']) {
      const h = makeHarness({
        text: { [rootPkgPath]: JSON.stringify({ dependencies: { foo: spec } }) },
      });
      const r = await createPackageManager(h.deps).update([{ name: 'foo', version: '1.0.0' }]);
      expect(r.ok, spec).toBe(false);
      expect(
        h.execCalls.some(c => c.cmd === 'npm'),
        spec,
      ).toBe(false);
    }
  });

  it.each(['error', 'ERR!'])('预检遇到 npm %s code ERESOLVE 返回冲突要点，不改文件也不重启', async label => {
    const restarts: Array<never> = [];
    const h = okHarness({
      failOn: 'npm',
      failStderr: `npm ${label} code ERESOLVE\nnpm ${label} Could not resolve dependency:\nnpm ${label} peer @aalis/core@"<0.9.0" from foo@1.0.0`,
      restarts,
    });
    const r = await createPackageManager(h.deps).update([{ name: '@aalis/core', version: '0.9.2' }]);
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain('预检未通过');
    expect(r.conflicts).toContain('peer @aalis/core@"<0.9.0" from foo@1.0.0');
    expect(h.execCalls.filter(c => c.cmd === 'npm')).toHaveLength(1); // 止于预检，没跑真装
    expect(h.deps.restartApp).not.toHaveBeenCalled();
    expect(restarts).toHaveLength(0);
  });

  it('根依赖含 workspace: 协议 → 拒绝（与 install 同一护栏）', async () => {
    const h = makeHarness({
      text: { [rootPkgPath]: '{"dependencies":{"@aalis/core":"workspace:*"}}' },
    });
    const r = await createPackageManager(h.deps).update([{ name: 'foo', version: '1.0.0' }]);
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain('workspace:');
    expect(h.execCalls.some(c => c.cmd === 'npm')).toBe(false);
  });

  describe('只换了点名的、经插件来源加载的插件包时原地重载，不重启', () => {
    const PLUGIN = '@zz/plugin-x';
    /** 已装的树（npm 的隐藏锁）每次现取自 tree，undefined 为读不到 */
    const readTreeFrom = (h: Harness, tree: () => string | undefined) => {
      const { readFile } = h.deps.fs;
      h.deps.fs.readFile = (async (path: string) => {
        if (path !== `${ROOT}/node_modules/.package-lock.json`) return readFile(path);
        const text = tree();
        if (text === undefined) throw fsError('ENOENT', path);
        return Buffer.from(text);
      }) as typeof readFile;
    };
    /**
     * 更新 PLUGIN 1.0.0 → 1.1.0。已装的树（node_modules/.package-lock.json）在真装（不带 --dry-run 的 npm install）之前是
     * before、之后是 after，undefined 为读不到；reload 是插件来源这一次重载的结果，loadFailure 是它记下的导入没成的原因。
     * failOn 照 makeHarness 让这一步失败，reinstall 指定回滚安装的异常结果
     */
    const run = async (
      opts: {
        registered?: string[];
        before?: Record<string, string | object>;
        after?: Record<string, string | object>;
        reload?: boolean;
        loadFailure?: string;
        failOn?: string;
        reinstall?: Reinstall;
        /** 点名的包承载撤销通道（市场页、它的服务端或包管理自己） */
        lifeline?: boolean;
      } = {},
    ) => {
      const h = makeHarness({
        text: {
          [rootPkgPath]: JSON.stringify({ dependencies: { [PLUGIN]: '^1.0.0' } }),
          [lockPath]: '{"lockfileVersion":3}',
          ...installedAt(PLUGIN, '1.0.0'),
        },
        registered: opts.registered ?? [PLUGIN],
        reinstall: opts.reinstall,
        failOn: opts.failOn,
      });
      const before = 'before' in opts ? opts.before : { [PLUGIN]: '1.0.0', lib: '2.0.0' };
      const after = 'after' in opts ? opts.after : { [PLUGIN]: '1.1.0', lib: '2.0.0' };
      const installed = () =>
        h.execCalls.some(c => c.cmd === 'npm' && c.args[0] === 'install' && !c.args.includes('--dry-run'));
      const treeOf = (versions: Record<string, string | object> | undefined) =>
        versions &&
        JSON.stringify({
          packages: Object.fromEntries(
            Object.entries(versions).map(([name, version]) => [
              `node_modules/${name}`,
              typeof version === 'string' ? { version } : version,
            ]),
          ),
        });
      readTreeFrom(h, () => treeOf(installed() ? after : before));
      let definition = {};
      h.deps.definition = () => definition;
      h.deps.reloadPlugin = vi.fn(async () => {
        if (opts.reload === false) return false;
        definition = {};
        return true;
      });
      h.deps.loadFailure = name => (name === PLUGIN ? opts.loadFailure : undefined);
      if (opts.lifeline) h.deps.recoveryChannelProviders = () => [PLUGIN];
      const manager = createPackageManager(h.deps);
      const r = await manager.update([{ name: PLUGIN, version: '1.1.0' }]);
      return { r, h, manager, reloaded: h.deps.reloadPlugin, restarted: h.deps.restartApp };
    };
    /** 真装（不带 --dry-run 的第一次 npm install）之后做的几步 */
    const afterInstall = (h: Harness) =>
      h.steps
        .slice(h.steps.findIndex(step => step.startsWith('npm install') && !step.includes('--dry-run')) + 1)
        .map(step => step.replace(/(\.aalis-restore)\.[\da-f-]+/g, '$1'));
    const restoreSteps = [
      `writeFile ${rootPkgPath}.aalis-restore`,
      `chmod ${rootPkgPath}.aalis-restore 644`,
      `rename ${rootPkgPath}.aalis-restore ${rootPkgPath}`,
      `writeFile ${lockPath}.aalis-restore`,
      `chmod ${lockPath}.aalis-restore 644`,
      `rename ${lockPath}.aalis-restore ${lockPath}`,
      `rm ${shrinkwrap}`,
    ];

    it('只更新经插件来源加载的目标时原地重载，之后运行中的按换上的版本算：盘上再换了版也只放行重装它', async () => {
      const { r, h, manager, reloaded, restarted } = await run();
      expect([r.ok, r.restarting]).toEqual([true, false]);
      expect(toSource(r.message)).toContain('不用重启');
      expect(reloaded).toHaveBeenCalledWith(PLUGIN);
      expect(restarted).not.toHaveBeenCalled();
      h.files.set(
        `${ROOT}/node_modules/${PLUGIN}/package.json`,
        JSON.stringify({ name: PLUGIN, version: '1.2.0', keywords: ['aalis-plugin'] }),
      );
      const result = await manager.install(`${PLUGIN}@1.2.0`);
      expect(result.ok).toBe(false);
      expect(toSource(result.message)).toContain('运行中的版本：1.1.0');
      expect((await manager.install(`${PLUGIN}@1.1.0`)).ok).toBe(true);
    });

    it.each([
      ['dependencies', undefined, true],
      ['dependencies', '1.0.1', true],
      ['dependencies', '1.0.0', false],
      ['optionalDependencies', undefined, true],
      ['peerDependencies', undefined, true],
    ] as const)('其他包从 %s 解析更新目标，嵌套版本为 %s 时按实际版本判断重启', async (field, nested, restart) => {
      const other = { version: '2.0.0', [field]: { [PLUGIN]: '^1.0.0' } };
      const { r, reloaded } = await run({
        before: { [PLUGIN]: '1.0.0', other },
        after: { [PLUGIN]: '1.1.0', other, ...(nested && { [`other/node_modules/${PLUGIN}`]: nested }) },
      });
      expect(r).toMatchObject({ ok: true, restarting: restart });
      expect(reloaded).toHaveBeenCalledTimes(restart ? 0 : 1);
    });

    it.each([true, false])('其他包依赖的可选 peer 在更新后是否可用发生变化时重启，更新前可用 %s', async present => {
      const other = {
        version: '1.0.0',
        peerDependencies: { helper: '*' },
        peerDependenciesMeta: { helper: { optional: true } },
      };
      const tree = (version: string, hasHelper: boolean) => ({
        [PLUGIN]: { version, dependencies: hasHelper ? { helper: '*' } : {} },
        other,
        ...(hasHelper && { helper: '1.0.0' }),
      });
      const { r, reloaded, restarted } = await run({ before: tree('1.0.0', present), after: tree('1.1.0', !present) });
      expect(r).toMatchObject({ ok: true, restarting: true });
      expect(restarted).toHaveBeenCalledOnce();
      expect(reloaded).not.toHaveBeenCalled();
    });

    it('目标引入的新包及其嵌套依赖不影响原地重载', async () => {
      const { r } = await run({
        after: {
          [PLUGIN]: { version: '1.1.0', dependencies: { fresh: '*' } },
          fresh: { version: '1.0.0', dependencies: { lib: '*' } },
          'fresh/node_modules/lib': '3.0.0',
          lib: '2.0.0',
        },
      });
      expect(r).toMatchObject({ ok: true, restarting: false });
    });

    it('更新目标独自换用另一版本时，不比较已移除的使用方', async () => {
      const { r } = await run({
        before: {
          [PLUGIN]: '1.0.0',
          removed: { version: '1.0.0', dependencies: { lib: '*' } },
          'removed/node_modules/lib': '1.0.0',
        },
        after: { [PLUGIN]: { version: '1.1.0', dependencies: { lib: '*' } }, lib: '2.0.0' },
      });
      expect(r).toMatchObject({ ok: true, restarting: false });
    });

    it('仍在的包新增嵌套目录时与最近上级解析出的版本比较', async () => {
      const shared = {
        other: '1.0.0',
        'other/node_modules/@zz/a': '1.0.0',
        'other/node_modules/lib': '2.0.0',
        lib: '1.0.0',
      };
      const { r } = await run({
        before: { ...shared, [PLUGIN]: '1.0.0' },
        after: { ...shared, [PLUGIN]: '1.1.0', 'other/node_modules/@zz/a/node_modules/lib': '1.0.0' },
      });
      expect(r).toMatchObject({ ok: true, restarting: true });
    });

    it.each([
      [undefined, '1.0.0', false],
      [undefined, '2.0.0', true],
      ['2.0.0', undefined, true],
    ] as const)('目标保留的依赖在顶层和包内之间移动时按解析版本判断重启，包内版本从 %s 到 %s', async (from, to, restart) => {
      const tree = (version: string, nested?: string) => ({
        [PLUGIN]: { version, dependencies: { lib: '*' } },
        lib: '1.0.0',
        ...(nested && { [`${PLUGIN}/node_modules/lib`]: nested }),
        other: { version: '1.0.0', optionalDependencies: { absent: '*' } },
      });
      const { r } = await run({ before: tree('1.0.0', from), after: tree('1.1.0', to) });
      expect(r).toMatchObject({ ok: true, restarting: restart });
    });

    it.each([true, false])('目标新增或去掉依赖时不与顶层同名包比较，更新前有依赖 %s', async present => {
      const tree = (version: string, usesLib: boolean) => ({
        [PLUGIN]: { version, dependencies: usesLib ? { lib: '*' } : {} },
        lib: '1.0.0',
        ...(usesLib && { [`${PLUGIN}/node_modules/lib`]: '2.0.0' }),
      });
      const { r } = await run({ before: tree('1.0.0', present), after: tree('1.1.0', !present) });
      expect(r).toMatchObject({ ok: true, restarting: false });
    });

    it.each([true, false])('目标的可选依赖只在一侧能解析时允许原地重载，更新前可用 %s', async present => {
      const tree = (version: string, available: boolean) => ({
        [PLUGIN]: { version, optionalDependencies: { lib: '*' } },
        ...(available && { lib: '1.0.0' }),
      });
      const { r } = await run({ before: tree('1.0.0', present), after: tree('1.1.0', !present) });
      expect(r).toMatchObject({ ok: true, restarting: false });
    });

    it('目标声明的包内依赖在同一路径升级时，顶层同名包版本不变也要重启，不原地重载', async () => {
      const tree = (version: string, nested: string) => ({
        [PLUGIN]: { version, dependencies: { lib: nested } },
        [`${PLUGIN}/node_modules/lib`]: nested,
        lib: '1.0.0',
      });
      const { r, restarted, reloaded } = await run({
        before: tree('1.0.0', '2.0.0'),
        after: tree('1.1.0', '2.1.0'),
      });
      expect(r).toMatchObject({ ok: true, restarting: true });
      expect(restarted).toHaveBeenCalledOnce();
      expect(reloaded).not.toHaveBeenCalled();
    });

    it.each([
      `${PLUGIN}/node_modules/lib`,
      `${PLUGIN}-other/node_modules/lib`,
      'other/node_modules/@zz/nested/node_modules/lib',
    ])('同路径嵌套依赖 %s 换版时重启，回滚不把它装到顶层', async path => {
      const { r, restarted, reloaded } = await run({
        before: { [PLUGIN]: '1.0.0', [path]: '2.0.0' },
        after: { [PLUGIN]: '1.1.0', [path]: '2.1.0' },
      });
      expect(r).toMatchObject({ ok: true, restarting: true });
      expect(reloaded).not.toHaveBeenCalled();
      const args = vi.mocked(restarted).mock.calls[0][0]?.postRestore?.args;
      expect(args?.slice(1).filter(arg => !arg.startsWith('-'))).toEqual([`${PLUGIN}@1.0.0`]);
      expect(args).toContain('--no-save');
    });

    it.each([
      ['other/node_modules/helper', '1.0.0', true],
      ['other/node_modules/helper', '2.0.0', false],
      [`${PLUGIN}/node_modules/helper`, '1.0.0', false],
      ['other/node_modules/@zz/a/node_modules/helper', '1.0.0', true],
      ['other/node_modules/@zz/a/node_modules/helper', '2.0.0', false],
    ] as const)('嵌套依赖 %s 的 %s 副本消失时按最近上级版本判断重启', async (path, version, restart) => {
      const shared = { other: '1.0.0', helper: '2.0.0', 'other/node_modules/@zz/a': '1.0.0' };
      const { r, reloaded } = await run({
        before: { ...shared, [PLUGIN]: '1.0.0', [path]: version },
        after: { ...shared, [PLUGIN]: '1.1.0' },
      });
      expect(r).toMatchObject({ ok: true, restarting: restart });
      expect(reloaded).toHaveBeenCalledTimes(restart ? 0 : 1);
    });

    it('嵌套依赖消失时优先使用中间一级的同名包', async () => {
      const shared = {
        other: '1.0.0',
        helper: '2.0.0',
        'other/node_modules/helper': '1.0.0',
        'other/node_modules/a': '1.0.0',
      };
      const { r } = await run({
        before: { ...shared, [PLUGIN]: '1.0.0', 'other/node_modules/a/node_modules/helper': '1.0.0' },
        after: { ...shared, [PLUGIN]: '1.1.0' },
      });
      expect(r.restarting).toBe(false);
    });

    it('回滚命令成功但仍实装新版时回报缺少的版本与手动恢复命令', async () => {
      const { r, h, restarted } = await run({ reload: false, loadFailure: 'boom', reinstall: 'noop' });
      expect(JSON.parse(h.files.get(`${ROOT}/node_modules/${PLUGIN}/package.json`)!).version).toBe('1.1.0');
      expect(r).toMatchObject({ ok: false, restarting: false });
      expect(toSource(r.message)).toContain(`未能确认 ${PLUGIN} 已装到 1.0.0`);
      expect(toSource(r.message)).toContain(`npm install "${PLUGIN}@1.0.0"`);
      expect(restarted).not.toHaveBeenCalled();
    });

    it('顺带改了别的包时重启，回滚凭据把点名的与顺带改了的都钉回旧版', async () => {
      const { restarted } = await run({ after: { [PLUGIN]: '1.1.0', lib: '2.1.0' } });
      const rollback = vi.mocked(restarted).mock.calls[0]?.[0];
      expect(rollback?.postRestore?.args).toEqual(expect.arrayContaining([`${PLUGIN}@1.0.0`, 'lib@2.0.0']));
    });

    it('重载没换成、插件来源没记下导入没成的原因（如内核拒收新定义）：照旧重启接管', async () => {
      const { r, reloaded, restarted } = await run({ reload: false });
      expect(reloaded).toHaveBeenCalledWith(PLUGIN);
      expect(restarted).toHaveBeenCalledTimes(1);
      expect(r.restarting).toBe(true);
    });

    it('新代码导入失败（插件来源记下了原因）：照回滚凭据就地装回旧版，旧代码还在跑、不重启；回执 ok 为 false，写出原因', async () => {
      const { r, h, restarted } = await run({ reload: false, loadFailure: 'SyntaxError: Unexpected token' });
      expect(restarted).not.toHaveBeenCalled();
      expect(toSource(r)).toEqual({
        ok: false,
        restarting: false,
        message: `${PLUGIN} 的新版没有加载上（SyntaxError: Unexpected token），已装回更新前的版本，这次没有更新任何包`,
      });
      // 先把两份文件还原到更新前，再钉回旧版装一遍：与重启时交给宿主的回滚凭据同一份
      expect(afterInstall(h)).toEqual([...restoreSteps, `npm install ${PLUGIN}@1.0.0 --no-save --no-audit --no-fund`]);
    });

    it('装回时文件没还原成：不跑钉回旧版的安装、不重启，回执写哪份没还原与之后怎样装回', async () => {
      const { r, h, restarted } = await run({ reload: false, loadFailure: 'boom', failOn: 'rename' });
      expect(restarted).not.toHaveBeenCalled();
      expect(afterInstall(h).some(c => c.startsWith('npm'))).toBe(false);
      expect(toSource(r)).toEqual({
        ok: false,
        restarting: false,
        message:
          `${PLUGIN} 的新版没有加载上（boom），装回更新前的版本没做完：这些文件没能还原，需要手动恢复：` +
          `${rootPkgPath}（rename 失败）、${lockPath}（rename 失败）；恢复之后在安装目录执行 ` +
          `npm install "${PLUGIN}@1.0.0" --no-save --no-audit --no-fund 装回旧版`,
      });
    });

    it('钉回旧版的安装没成：不重启，回执写原因与手动装回的命令', async () => {
      const { r, restarted } = await run({ reload: false, loadFailure: 'boom', reinstall: 'fail' });
      expect(restarted).not.toHaveBeenCalled();
      expect(toSource(r)).toMatchObject({ ok: false, restarting: false });
      expect(toSource(r.message)).toBe(
        `${PLUGIN} 的新版没有加载上（boom），装回更新前的版本没做完：package.json 与锁文件已还原，装回旧版的安装没成` +
          `（${toSource(describeNpmFailure('npm error code E404'))}）；在安装目录执行 ` +
          `npm install "${PLUGIN}@1.0.0" --no-save --no-audit --no-fund 即可装回`,
      );
    });

    describe('几个包一起更新，后面一个的新代码导入失败', () => {
      const OTHER = '@zz/plugin-y';
      const both = async (restartApp?: () => void, failOn?: string) => {
        const h = makeHarness({
          text: {
            [rootPkgPath]: JSON.stringify({ dependencies: { [PLUGIN]: '^1.0.0', [OTHER]: '^2.0.0' } }),
            [lockPath]: '{"lockfileVersion":3}',
            ...installedAt(PLUGIN, '1.0.0'),
            ...installedAt(OTHER, '2.0.0'),
          },
          registered: [PLUGIN, OTHER],
          failOn,
        });
        const installed = () =>
          h.execCalls.some(c => c.cmd === 'npm' && c.args[0] === 'install' && !c.args.includes('--dry-run'));
        const tree = (a: string, b: string) =>
          JSON.stringify({
            packages: { [`node_modules/${PLUGIN}`]: { version: a }, [`node_modules/${OTHER}`]: { version: b } },
          });
        readTreeFrom(h, () => (installed() ? tree('1.1.0', '2.1.0') : tree('1.0.0', '2.0.0')));
        h.deps.reloadPlugin = vi.fn(async name => name === PLUGIN);
        h.deps.loadFailure = name => (name === OTHER ? 'boom' : undefined);
        if (restartApp) h.deps.restartApp = vi.fn(restartApp);
        const pm = createPackageManager(h.deps);
        const r = await pm.update([
          { name: PLUGIN, version: '1.1.0' },
          { name: OTHER, version: '2.1.0' },
        ]);
        return { r, h, pm };
      };

      it('就地装回全部；前面已换上新代码的随重启换回，重启不带回滚凭据（盘上已是更新前的样子），之后不再受理操作', async () => {
        const { r, h, pm } = await both();
        expect(h.deps.reloadPlugin).toHaveBeenCalledTimes(2);
        expect(afterInstall(h)).toEqual([
          ...restoreSteps,
          `npm install ${PLUGIN}@1.0.0 ${OTHER}@2.0.0 --no-save --no-audit --no-fund`,
        ]);
        expect(vi.mocked(h.deps.restartApp).mock.calls).toEqual([[]]);
        expect(toSource(r)).toEqual({
          ok: false,
          restarting: true,
          message: `${OTHER} 的新版没有加载上（boom），已装回更新前的版本；${PLUGIN} 已换上的新代码随重启换回，正在重启…`,
        });
        // 重启是延迟发生的，这段窗口里放新操作进来会被进程退出腰斩
        expect(toSource((await pm.install('bar')).message)).toContain('正在进行中');
      });

      it('装回没做完：不重启，回执另写已换上新代码的要在装回之后重启才换回', async () => {
        const { r, h } = await both(undefined, 'rename');
        expect(h.deps.restartApp).not.toHaveBeenCalled();
        expect(toSource(r)).toMatchObject({ ok: false, restarting: false });
        expect(toSource(r.message)).toMatch(
          new RegExp(`装回更新前的版本没做完：.*；${PLUGIN} 已换上了新代码，装回旧版之后重启应用才换回$`),
        );
      });

      it('宿主不能自己重启：回执写明已换上新代码的要手动重启才换回，包管理照常可用', async () => {
        const { r } = await both(() => {
          throw new Error('不能重启');
        });
        expect(toSource(r)).toEqual({
          ok: false,
          restarting: false,
          message:
            `${OTHER} 的新版没有加载上（boom），已装回更新前的版本；${PLUGIN} 已换上了新代码，` +
            '应用无法自己重启（不能重启），手动重启后换回',
        });
      });
    });

    it('安装顺带改了别的包的版本、点名的不是经插件来源加载的插件、读不到装前或装后的树、点名的承载撤销通道：都不重载，照旧重启', async () => {
      for (const [label, opts] of [
        ['承载撤销通道（重载它要关掉正在处理这次更新的激活）', { lifeline: true }],
        ['顺带改了别的包', { after: { [PLUGIN]: '1.1.0', lib: '2.1.0' } }],
        ['不是经插件来源加载的', { registered: [] }],
        ['读不到装前的树', { before: undefined }],
        ['读不到装后的树', { after: undefined }],
      ] satisfies Array<[string, Parameters<typeof run>[0]]>) {
        const { r, reloaded, restarted } = await run(opts);
        expect(reloaded, label).not.toHaveBeenCalled();
        expect(restarted, label).toHaveBeenCalledTimes(1);
        expect(r.restarting, label).toBe(true);
      }
    });
  });
});

// ════════════════════════════════════════════════════════════
// 串行闸
//
// install / uninstall / update 都改**同一个**根 package.json，而 npm 是「读整份 →
// 改内存 → 整份写回」。并行 = 丢失更新：后写者整份覆盖，先写者新增的依赖消失，而包的
// 文件已落进 node_modules —— 加载器只遍历根依赖的键、从不扫目录，那个包就此永不加载。
//
// 原地重载后释放锁，宿主受理重启后持续拒绝新操作。
// ════════════════════════════════════════════════════════════

describe('串行闸（一次只允许一个包管理操作）', () => {
  const rootPkgPath = `${ROOT}/package.json`;

  /** 让 npm 命令挂起到我们放行为止，好制造「操作进行中」的窗口。 */
  function gatedHarness() {
    const { promise: gate, resolve: release } = deferred();
    const h = makeHarness({
      registered: ['foo', 'bar'],
      text: { [rootPkgPath]: '{"dependencies":{"foo":"^1.0.0","bar":"^1.0.0"}}' },
    });
    const orig = h.deps.proc.execFile;
    h.deps.proc.execFile = (async (cmd: string, args: readonly string[], opts: unknown) => {
      if (cmd === 'npm') await gate;
      return (orig as (...a: unknown[]) => unknown)(cmd, args, opts);
    }) as typeof h.deps.proc.execFile;
    return { h, release };
  }

  it('安装进行中时，第二个安装被拒绝而非排队', async () => {
    const { h, release } = gatedHarness();
    const pm = createPackageManager(h.deps);
    const first = pm.install('foo');
    // 让第一个走到挂起的 npm 调用
    await new Promise(r => setTimeout(r, 0));
    const second = await pm.install('bar');
    expect(second.ok).toBe(false);
    expect(toSource(second.message)).toContain('正在进行中');
    release();
    expect((await first).ok).toBe(true);
  });

  it('闸跨操作类型生效：安装进行中时卸载与更新同样被拒', async () => {
    const { h, release } = gatedHarness();
    const pm = createPackageManager(h.deps);
    const first = pm.install('foo');
    await new Promise(r => setTimeout(r, 0));
    expect(toSource((await pm.uninstall('bar')).message)).toContain('正在进行中');
    expect(toSource((await pm.update([{ name: 'foo', version: '1.0.1' }])).message)).toContain('正在进行中');
    release();
    await first;
  });

  it('操作结束后释放，后续可正常进行', async () => {
    const { h, release } = gatedHarness();
    const pm = createPackageManager(h.deps);
    const first = pm.install('foo');
    await new Promise(r => setTimeout(r, 0));
    release();
    await first;
    const second = await pm.install('bar');
    expect(second.ok).toBe(true); // 闸已放开
  });

  it('失败也释放：不会因一次报错就把闸永久卡死', async () => {
    const h = makeHarness({
      failOn: 'npm',
      text: { [rootPkgPath]: '{"dependencies":{"foo":"^1.0.0"}}' },
    });
    const pm = createPackageManager(h.deps);
    expect((await pm.install('foo')).ok).toBe(false);
    const again = await pm.install('foo');
    expect(toSource(again.message)).not.toContain('正在进行中'); // 闸已释放，是真的又跑了一次
  });

  it('update 成功后**不释放**：重启是延迟发生的，此窗口内的新操作会被 process.exit 腰斩', async () => {
    const h = makeHarness({
      text: {
        [rootPkgPath]: '{"dependencies":{"foo":"^1.0.0"}}',
        [`${ROOT}/node_modules/foo/package.json`]: '{"name":"foo","version":"1.0.0"}',
      },
    });
    const pm = createPackageManager(h.deps);
    const r = await pm.update([{ name: 'foo', version: '1.0.1' }]);
    expect(r.ok).toBe(true);
    expect(r.restarting).toBe(true);
    const after = await pm.install('bar');
    expect(after.ok).toBe(false);
    expect(toSource(after.message)).toContain('正在进行中');
  });
});

describe('uninstall', () => {
  const rootPkgPath = `${ROOT}/package.json`;
  /** 目标包的 package.json（决定类型闸）+ 根依赖声明（决定来源闸）。 */
  const harness = (keywords: string[], request = '^1.0.0') =>
    makeHarness({
      text: {
        [rootPkgPath]: JSON.stringify({ dependencies: { '@scope/foo': request } }),
        [`${ROOT}/node_modules/@scope/foo/package.json`]: JSON.stringify({ name: '@scope/foo', keywords }),
      },
    });

  it('插件：npm uninstall 摘根依赖 + unload；配置默认留着，回执写明', async () => {
    // 只 dispose 运行时实例是不够的——依赖声明还在，下次启动加载器会把它装载回来。
    const h = harness(['aalis', 'aalis-plugin']);
    const r = await createPackageManager(h.deps).uninstall('@scope/foo');
    expect(r.ok).toBe(true);
    const npm = h.execCalls.filter(c => c.cmd === 'npm');
    expect(npm).toHaveLength(1);
    expect(npm[0].args[0]).toBe('uninstall');
    expect(npm[0].args).toContain('@scope/foo');
    expect(
      h.steps.filter(step => step.startsWith('rm ')),
      '不删任何目录——那条路径能删掉用户自己的源码',
    ).toHaveLength(0);
    expect(h.deps.unloadPlugin).toHaveBeenCalledWith('@scope/foo');
    // 与在终端里 npm uninstall 一致：配置段与密钥留着，只清停用标记
    expect(h.deps.cleanupConfig).toHaveBeenCalledWith(['@scope/foo'], false);
    expect(toSource(r.message)).toBe(
      '插件 @scope/foo 已卸载（已从根依赖与 node_modules 移除）。它的配置留在配置文件里，重装后照原配置启动；' +
        '写在数据目录 state/ 等处的数据不会删除，需要时请手动清理。',
    );
  });

  it('选了同时删除配置：交给 cleanupConfig 删配置段，回执写明只有它用的密钥一并删除', async () => {
    const h = harness(['aalis', 'aalis-plugin']);
    const r = await createPackageManager(h.deps).uninstall('@scope/foo', { removeConfig: true });
    expect(r.ok, toSource(r.message)).toBe(true);
    expect(h.deps.cleanupConfig).toHaveBeenCalledWith(['@scope/foo'], true);
    expect(toSource(r.message)).toBe(
      '插件 @scope/foo 已卸载（已从根依赖与 node_modules 移除）。它的配置已从配置文件删除，只有它用的密钥一并删除；' +
        '写在数据目录 state/ 等处的数据不会删除，需要时请手动清理。',
    );
  });

  it('配置文件没写成：包已卸掉，回执仍 ok，写明原因与要手动处理的残留', async () => {
    for (const removeConfig of [false, true]) {
      const h = harness(['aalis', 'aalis-plugin']);
      h.deps.cleanupConfig = vi.fn(async () => {
        throw new Error('写盘失败');
      });
      const r = await createPackageManager(h.deps).uninstall('@scope/foo', { removeConfig });
      expect(toSource(r)).toEqual({
        ok: true,
        message:
          '插件 @scope/foo 已卸载（已从根依赖与 node_modules 移除），但配置文件没写成（写盘失败）：' +
          `需要时手动删掉配置文件里它的${removeConfig ? '配置段与' : ''}停用标记。`,
      });
    }
  });

  it('卸实例的清理卡住：不等它关完，照样整理配置、回执', async () => {
    const h = harness(['aalis', 'aalis-plugin']);
    h.deps.unloadPlugin = vi.fn(() => new Promise<void>(() => {}));
    const r = await createPackageManager(h.deps).uninstall('@scope/foo');
    expect(r.ok, toSource(r.message)).toBe(true);
    expect(h.deps.unloadPlugin).toHaveBeenCalledWith('@scope/foo');
    expect(h.deps.cleanupConfig).toHaveBeenCalledWith(['@scope/foo'], false);
  });

  it('卸载时清理 npm 运行期间登记的同包实例与配置', async () => {
    const h = harness(['aalis-plugin']);
    const name = '@scope/foo';
    const extra = `${name}:extra`;
    h.deps.pluginStatus = () => {
      const ids = h.execCalls.some(c => c.args[0] === 'uninstall') ? [name, extra] : [name];
      return ids.map(instanceId => ({ ...snap(name, 'active'), instanceId }));
    };
    expect((await createPackageManager(h.deps).uninstall(name)).ok).toBe(true);
    expect(vi.mocked(h.deps.unloadPlugin).mock.calls.toSorted()).toEqual([[name], [extra]]);
    expect(vi.mocked(h.deps.cleanupConfig).mock.calls.map(([ids]) => ids.toSorted())).toEqual([[name, extra]]);
  });

  it('卸载按定义 name 枚举全部 instanceId（主 + name:suffix），逐个 unload，配置一次整理全部实例', async () => {
    const h = harness(['aalis', 'aalis-plugin']);
    h.deps.pluginStatus = () =>
      ['@scope/foo', '@scope/foo:one', '@scope/foo:two'].map(instanceId => ({
        ...snap('@scope/foo', 'active'),
        instanceId,
      }));
    const r = await createPackageManager(h.deps).uninstall('@scope/foo');
    expect(r.ok, toSource(r.message)).toBe(true);
    expect(h.deps.unloadPlugin).toHaveBeenCalledTimes(3);
    expect(h.deps.unloadPlugin).toHaveBeenCalledWith('@scope/foo');
    expect(h.deps.unloadPlugin).toHaveBeenCalledWith('@scope/foo:one');
    expect(h.deps.unloadPlugin).toHaveBeenCalledWith('@scope/foo:two');
    expect(h.deps.cleanupConfig).toHaveBeenCalledTimes(1);
    expect(h.deps.cleanupConfig).toHaveBeenCalledWith(['@scope/foo', '@scope/foo:one', '@scope/foo:two'], false);
  });

  it('插件名被宿主直接登记的插件占着：只卸包，不卸那个插件的实例、不过服务依赖者闸、不整理配置，回执写明', async () => {
    const h = harness(['aalis', 'aalis-plugin']);
    h.deps.isPluginRegistered = name => name === '@scope/foo';
    h.deps.loaded = () => false;
    // 宿主登记的那个插件是 svc 唯一的提供者，有插件 required 它
    usePlugins(h.deps, [
      snap('@scope/foo', 'active', { registers: ['svc'], declares: ['svc'] }),
      snap('consumer', 'active', { requires: ['svc'] }),
    ]);
    const pm = createPackageManager(h.deps);
    expect(pm.serviceDependents('@scope/foo'), '卸载前的预警与卸载闸同一份判定').toEqual([]);
    const r = await pm.uninstall('@scope/foo', { removeConfig: true });
    expect(toSource(r)).toEqual({
      ok: true,
      message:
        '@scope/foo 已卸载（已从根依赖与 node_modules 移除）。宿主直接登记了同名的插件，这个包没有加载过，' +
        '那个插件与配置文件都没有改动。',
    });
    expect(h.execCalls.filter(c => c.cmd === 'npm' && c.args[0] === 'uninstall')).toHaveLength(1);
    expect(h.deps.unloadPlugin).not.toHaveBeenCalled();
    expect(h.deps.cleanupConfig).not.toHaveBeenCalled();
  });

  it('包没有加载上、插件名也没被占着：照常整理以它的名字登记的配置段与停用标记', async () => {
    const h = harness(['aalis', 'aalis-plugin']);
    h.deps.isPluginRegistered = () => false;
    h.deps.loaded = () => false;
    const r = await createPackageManager(h.deps).uninstall('@scope/foo', { removeConfig: true });
    expect(r.ok, toSource(r.message)).toBe(true);
    expect(h.deps.cleanupConfig).toHaveBeenCalledWith(['@scope/foo'], true);
    expect(toSource(r.message)).toContain('它的配置已从配置文件删除');
  });

  it('客户端包可卸——只要它不承载当前的撤销通道', async () => {
    const h = harness(['aalis', 'aalis-interface']);
    h.deps.recoveryChannelProviders = () => ['@scope/other-ui'];
    expect((await createPackageManager(h.deps).uninstall('@scope/foo')).ok).toBe(true);
  });

  // 市场页、托管它的服务端与装卸能力都承载撤销通道，界面包和插件包都要检查。
  it.each([
    ['客户端', ['aalis', 'aalis-interface']],
    ['插件', ['aalis', 'aalis-plugin']],
  ])('自锁闸拦住承载撤销通道的 %s', async (_label, kw) => {
    const h = harness(kw as string[]);
    h.deps.recoveryChannelProviders = () => ['@scope/foo'];
    const r = await createPackageManager(h.deps).uninstall('@scope/foo');
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain('承载市场');
    expect(toSource(r.message), '要给出可操作的出路，而不是只说不行').toContain('切换');
    expect(h.execCalls.some(c => c.cmd === 'npm')).toBe(false);
  });

  it('查不到承载者时不误挡（未启用 WebUI 的部署）', async () => {
    const h = harness(['aalis', 'aalis-interface']);
    h.deps.recoveryChannelProviders = () => [];
    expect((await createPackageManager(h.deps).uninstall('@scope/foo')).ok).toBe(true);
  });

  it('不在承载名单里的普通插件照常可卸', async () => {
    const h = harness(['aalis', 'aalis-plugin']);
    h.deps.recoveryChannelProviders = () => ['@aalis/plugin-webui-server'];
    expect((await createPackageManager(h.deps).uninstall('@scope/foo')).ok).toBe(true);
  });

  // ── 闸三：服务依赖者（与市场卸载前预警同一份判定）──
  it('卸掉某服务的唯一提供者会打断 required 它的插件 → 服务层拒绝，不跑 npm', async () => {
    const h = harness(['aalis', 'aalis-plugin']);
    usePlugins(h.deps, [
      snap('@scope/foo', 'active', { registers: ['llm'], declares: ['llm'] }),
      snap('@scope/agent', 'active', { registers: ['agent'], declares: ['agent'], requires: ['llm'] }),
    ]);
    const pm = createPackageManager(h.deps);
    expect(pm.serviceDependents('@scope/foo'), '预警查询与闸同一份判定').toEqual(['@scope/agent']);
    const r = await pm.uninstall('@scope/foo');
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain('@scope/agent');
    expect(toSource(r.message), '已停用的依赖方不算，停用它们即可放行').toContain(
      '请先停用它们，或启用 / 安装替代提供者',
    );
    expect(h.execCalls.some(c => c.cmd === 'npm')).toBe(false);
    expect(h.deps.unloadPlugin).not.toHaveBeenCalled();
  });

  it('唯一提供者自己激活失败（如待配置）→ 依赖方本来就缺这个服务，闸放行，换一个提供者不用先停用依赖方', async () => {
    const h = harness(['aalis', 'aalis-plugin']);
    usePlugins(h.deps, [
      snap('@scope/foo', 'error', { declares: ['embedding'] }),
      snap('@scope/vector', 'pending', { declares: ['semantic-memory'], requires: ['embedding'] }),
    ]);
    const pm = createPackageManager(h.deps);
    expect(pm.serviceDependents('@scope/foo'), '卸载前预警同一份判定').toEqual([]);
    expect((await pm.uninstall('@scope/foo')).ok).toBe(true);
    expect(h.execCalls.some(c => c.cmd === 'npm' && c.args[0] === 'uninstall')).toBe(true);
  });

  it('唯一提供者 pending 而只是在等（它要的服务的提供者在激活，宿主提供的服务算在）→ 马上就提供，照常拦下并列出依赖方', async () => {
    const h = harness(['aalis', 'aalis-plugin']);
    usePlugins(
      h.deps,
      [
        snap('@scope/foo', 'pending', { declares: ['semantic-memory'], requires: ['embedding', 'host-config'] }),
        snap('@scope/embed', 'activating', { declares: ['embedding'] }),
        snap('@scope/recall', 'pending', { requires: ['semantic-memory'] }),
      ],
      ['host-config'],
    );
    const pm = createPackageManager(h.deps);
    expect(pm.serviceDependents('@scope/foo'), '卸载前预警同一份判定').toEqual(['@scope/recall']);
    const r = await pm.uninstall('@scope/foo');
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain('@scope/recall');
    expect(h.execCalls.some(c => c.cmd === 'npm')).toBe(false);
  });

  it('服务还有别的提供者 → 服务依赖者闸放行', async () => {
    const h = harness(['aalis', 'aalis-plugin']);
    usePlugins(h.deps, [
      snap('@scope/foo', 'active', { registers: ['llm'], declares: ['llm'] }),
      snap('@scope/other-llm', 'active', { registers: ['llm'], declares: ['llm'] }),
      snap('@scope/agent', 'active', { registers: ['agent'], declares: ['agent'], requires: ['llm'] }),
    ]);
    expect((await createPackageManager(h.deps).uninstall('@scope/foo')).ok).toBe(true);
  });

  // ── 闸一：类型 ──
  it.each([
    ['aalis-core', '内核', '(core)', 'cannot start'],
    ['aalis-runtime', '工具链', '(toolchain)', 'cannot start'],
    ['aalis-api', '服务契约', '(service contract)', 'prunes it'],
    ['aalis-schema', '数据规范', '(data schema)', 'prunes it'],
    ['aalis-util', '工具库', '(utility library)', 'prunes it'],
  ])('拒卸 %s（%s 不是插件，不在市场职权内）；种类名与说明按读者语言', async (kw, label, en, hint) => {
    const h = harness(['aalis', kw]);
    const r = await createPackageManager(h.deps).uninstall('@scope/foo');
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain(label);
    // 措辞必须指出带外途径：owner 权限很高，拦的不是权限而是「这个操作会销毁你用来撤销它的通道」
    expect(toSource(r.message)).toContain('npm uninstall');
    expect(isTextRef(r.message) && resolveText(r.message, ['en'])).toContain(`@scope/foo ${en} is not a plugin`);
    expect(isTextRef(r.message) && resolveText(r.message, ['en'])).toContain(hint);
    expect(h.execCalls.some(c => c.cmd === 'npm')).toBe(false);
    expect(h.deps.unloadPlugin).not.toHaveBeenCalled();
  });

  // ── 闸二：来源 ──
  it.each([
    ['workspace:*', 'git'],
    ['file:../local', '源码'],
    ['github:u/r', '依赖声明'],
    ['npm:other@^1', '依赖声明'],
  ])('拒卸非 registry 来源 %s', async (request, hint) => {
    const h = harness(['aalis', 'aalis-plugin'], request);
    const r = await createPackageManager(h.deps).uninstall('@scope/foo');
    expect(r.ok, request).toBe(false);
    expect(toSource(r.message), request).toContain(hint);
    expect(h.execCalls.some(c => c.cmd === 'npm')).toBe(false);
  });

  it('传递依赖（不在根依赖里）→ 拒绝，说明它随父包被自动剪枝', async () => {
    const h = makeHarness({
      text: {
        [rootPkgPath]: '{"dependencies":{}}',
        [`${ROOT}/node_modules/@scope/foo/package.json`]: '{"name":"@scope/foo","keywords":["aalis-plugin"]}',
      },
    });
    const r = await createPackageManager(h.deps).uninstall('@scope/foo');
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain('剪枝');
  });

  it('读不到目标 package.json、也没有加载上 → 拒绝（无从确认它是什么就不动）', async () => {
    const h = makeHarness({ text: { [rootPkgPath]: '{"dependencies":{"@scope/foo":"^1.0.0"}}' }, registered: [] });
    const r = await createPackageManager(h.deps).uninstall('@scope/foo');
    expect(r.ok).toBe(false);
    // 市场无法卸载时给出手动的路
    expect(toSource(r.message)).toBe(
      '读不到 @scope/foo 的 package.json，无法确认它是什么，市场不卸；确认要卸就在项目目录执行 npm uninstall @scope/foo 后重启',
    );
    expect(h.execCalls.some(c => c.cmd === 'npm')).toBe(false);
  });

  it('宿主从安装集之外加载的插件（不在 node_modules 里却已加载上）→ 卸载不适用，回执写明怎么卸下', async () => {
    const h = makeHarness({ text: { [rootPkgPath]: '{"dependencies":{}}' }, registered: ['zz-self'] });
    const r = await createPackageManager(h.deps).uninstall('zz-self');
    expect(toSource(r)).toEqual({
      ok: false,
      message:
        'zz-self 不是装在安装集里的包，是宿主从别处加载的插件（如数据目录 self/custom-plugins 里她写的），卸载不适用：要卸下就删掉它的文件夹',
    });
    expect(h.execCalls.some(c => c.cmd === 'npm')).toBe(false);
  });

  it('非法包名在服务层被拒，一次 npm 都不发', async () => {
    for (const evil of ['../../etc', '@x/../../etc', 'a/b', '..', '--force']) {
      const h = harness(['aalis-plugin']);
      const r = await createPackageManager(h.deps).uninstall(evil);
      expect(r.ok, evil).toBe(false);
      expect(toSource(r.message), evil).toContain('非法包名');
      expect(
        h.execCalls.some(c => c.cmd === 'npm'),
        evil,
      ).toBe(false);
      expect(h.deps.unloadPlugin).not.toHaveBeenCalled();
    }
  });
});

// ════════════════════════════════════════════════════════════
// 自锁闸的**生产接线**
//
// 经 App 装载市场，验证带作用域的插件名在卸载闸里能匹配到服务提供者。
// ════════════════════════════════════════════════════════════
describe('自锁闸：生产接线算出的撤销通道名单', () => {
  async function bootWithChannels() {
    const app = new App({ logger: silentLogger() });

    /** 提供单个服务的桩插件：实例 id = 包名，于是 contextId 也是包名（与真实加载器一致）。 */
    const stubPlugin = (pkg: string, service: string) => {
      const descriptor = defineService<object>(service);
      return definePlugin({
        name: pkg,
        uses: { provide },
        apply(caps) {
          caps.provide.use(descriptor, {});
        },
      });
    };
    // 另两个撤销通道各以自己的包名注册（scoped 包名带 /）
    for (const [svc, pkg] of [
      ['webui-client', '@aalis/plugin-webui-client'],
      ['webui-server', '@aalis/plugin-webui-server'],
    ] as const) {
      await app.plugins.register(stubPlugin(pkg, svc));
    }
    // package-manager 自己按真实形态装载，它 provide 出来的 contextId 就是包名。
    // **不能**另注册一个同名桩——那会占住解析结果，拿不到真服务。
    // 闸的顺序是「先读 package.json 判类型、再查撤销通道」，所以得让这几个包可解析——
    // 安装集里放上它们的 package.json（它们在真实部署里本就装着）。
    const root = installDir();
    for (const [name, keyword] of [
      ['@aalis/plugin-webui-client', 'aalis-interface'],
      ['@aalis/plugin-webui-server', 'aalis-plugin'],
      ['@aalis/plugin-package-manager', 'aalis-plugin'],
    ]) {
      diskFiles.set(`${root}/node_modules/${name}/package.json`, JSON.stringify({ keywords: ['aalis', keyword] }));
    }
    app.bind({ provide }).provide.use(defineService<object>('process'), diskProcess(root));
    return { app, svc: await activateMarket(app, root) };
  }

  it('卸载三个撤销通道之一 → 被闸拦下（scoped 包名不得被切分）', async () => {
    const { app, svc } = await bootWithChannels();
    try {
      for (const pkg of ['@aalis/plugin-webui-client', '@aalis/plugin-webui-server', '@aalis/plugin-package-manager']) {
        const r = await svc.uninstall(pkg);
        expect(r.ok, `${pkg} 必须被自锁闸拦下`).toBe(false);
        expect(toSource(r.message), `${pkg} 的拒绝理由应指向撤销通道`).toContain('正在承载市场/管理界面本身');
      }
    } finally {
      await app.stop();
    }
  });

  it('普通插件不被误拦（闸只拦当前生效的撤销通道）', async () => {
    const { app, svc } = await bootWithChannels();
    try {
      const r = await svc.uninstall('@aalis/plugin-nonexistent-probe');
      // 会因别的原因失败（读不到 package.json / 不是插件），但**不能**是自锁闸那条理由
      expect(toSource(r.message)).not.toContain('正在承载市场/管理界面本身');
    } finally {
      await app.stop();
    }
  });
});

// ════════════════════════════════════════════════════════════
// 就位判据 / 卸载枚举：生产接线（createService）
//
// 经 App 装载市场，核对插件就位状态与卸载时撤掉的全部实例。
// ════════════════════════════════════════════════════════════

/** 新建的安装目录（真实路径：回滚凭据里记的是它）；用例做完删掉 */
function installDir(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-pm-install-')));
  installDirs.push(root);
  return root;
}

/** 只装着 name 这一个包的安装目录，并装载市场 */
async function singlePackage(app: App, name: string, meta: { keywords?: string[]; version?: string }) {
  const root = installDir();
  diskFiles.set(`${root}/package.json`, JSON.stringify({ dependencies: { [name]: '^1.0.0' } }));
  diskFiles.set(`${root}/node_modules/${name}/package.json`, JSON.stringify({ name, ...meta }));
  app.bind({ provide }).provide.use(defineService<object>('process'), diskProcess(root));
  return { root, svc: await activateMarket(app, root) };
}

async function activateMarket(app: App, root: string, setup?: (app: App) => void) {
  provideHostPaths(app, root);
  setup?.(app);
  await registerNetwork(app);
  await app.plugins.register(packageManagerPlugin, {});
  await pluginsSettled(app);
  return marketService(app);
}

function marketService(app: App) {
  const svc = app.bind({ services }).services.use.get(packageManager);
  if (!svc) throw new Error('package-manager 未就绪');
  return svc;
}

function writePlugin(proj: string, dependencies: Record<string, string>, pkg: string, { name = pkg, apply = '' } = {}) {
  dependencies[pkg] = '1.0.0';
  writeFileSync(join(proj, 'package.json'), JSON.stringify({ name: 'host', private: true, dependencies }));
  const dir = join(proj, 'node_modules', pkg);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: pkg, version: '1.0.0', main: 'index.mjs', keywords: ['aalis-plugin'] }),
  );
  writeFileSync(join(dir, 'index.mjs'), `export default { name: "${name}", apply() {${apply}} };\n`);
}

const productionApps: App[] = [];
const installDirs: string[] = [];
afterEach(async () => {
  for (const app of productionApps.splice(0)) await app.stop().catch(() => {});
  for (const dir of installDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 在 proj 这个真目录里装卸的 npm 替身：装写明版本的包时把它的包清单改成这一版，卸时从根依赖里去掉；读开机标识的 sysctl 照跑 */
function diskProcess(proj: string, npmCalls?: string[][]) {
  return {
    execFile: async (cmd: string, args: readonly string[]) => {
      if (cmd !== 'npm') return { stdout: execFileSync(cmd, args, { encoding: 'utf8' }), stderr: '', code: 0 };
      npmCalls?.push([...args]);
      const edit = (
        path: string,
        change: (json: { version?: string; dependencies: Record<string, string> }) => void,
      ) => {
        const json = JSON.parse(readFileSync(path, 'utf8'));
        change(json);
        writeFileSync(path, JSON.stringify(json));
      };
      if (args[0] === 'install' && !args.includes('--dry-run')) {
        const name = stripVersion(args[1]);
        const version = args[1].slice(name.length + 1);
        if (version)
          edit(join(proj, 'node_modules', name, 'package.json'), json => {
            json.version = version;
          });
      }
      if (args[0] === 'uninstall')
        edit(join(proj, 'package.json'), json => {
          delete json.dependencies[args[1]];
        });
      return { stdout: args[0] === 'view' ? '["aalis-plugin"]' : '', stderr: '', code: 0 };
    },
    makeTempDir: async () => ({ path: installDir(), cleanup: async () => undefined }),
  };
}

/**
 * 插件来源替身：注册表里的插件都当作经它从同名的包加载的，与发现驱动登记的插件一样；declared 是各包的包清单声明
 * （插件名 → 服务名）
 */
function provideLoadedSource(app: App, declared: Record<string, string[]> = {}) {
  app.bind({ provide }).provide.use(pluginSource, {
    rescan: async () => [],
    loaded: name => app.plugins.getPlugin(name) !== undefined,
    declaredProvides: name => (app.plugins.getStatus().some(p => p.name === name) ? (declared[name] ?? []) : undefined),
    loadFailure: () => undefined,
  });
}

describe('生产接线：装卸按插件名（即包名），卸载清理全部实例', () => {
  /**
   * 被卸的包有三个实例（主与两个后缀）：主实例的配置段引用一个只有它用的密钥，后缀 one 引用一个别的插件也在用的，
   * one 带着停用标记。配置文档与密钥存储都落盘（替身记下每次写出的密钥）
   */
  async function bootReuser({ failConfigSave = false, disabled = true } = {}) {
    const TARGET = 'audit-pm-reuser';
    const tag = defineService<{ id: string }>('audit-pm-tag');
    const savedSecrets: Record<string, unknown>[] = [];
    const { app, store } = hostedApp(
      {
        plugins: {
          [TARGET]: { slot: 'main', apiKey: { $secret: 'own' } },
          [`${TARGET}:one`]: { slot: 'one', token: { $secret: 'shared' } },
          [`${TARGET}:two`]: { slot: 'two' },
          'audit-pm-other': { token: { $secret: 'shared' } },
        },
        disabledPlugins: disabled ? [`${TARGET}:one`] : [],
      },
      {
        provider: {
          save() {
            if (failConfigSave) throw new Error('写盘失败');
          },
        },
        secrets: {
          values: { own: 'o', shared: 's' },
          provider: { save: values => void savedSecrets.push(structuredClone(values)) },
        },
      },
    );
    productionApps.push(app);
    const host = app.bind({ provide, services });

    const def = definePlugin({
      name: TARGET,
      uses: { provide, lifecycle },
      apply(caps) {
        caps.provide.use(tag, { id: caps.lifecycle.use.id });
      },
    });
    await app.plugins.register(def, { slot: 'main' });
    await app.plugins.register(def, { slot: 'one' }, `${TARGET}:one`);
    await app.plugins.register(def, { slot: 'two' }, `${TARGET}:two`);
    await pluginsSettled(app);
    provideLoadedSource(app);

    const { svc } = await singlePackage(app, TARGET, { keywords: ['aalis', 'aalis-plugin'] });
    expect(app.plugins.getPlugin('@aalis/plugin-package-manager')?.state).toBe('active');
    expect(app.plugins.getStatus().filter(p => p.name === TARGET)).toHaveLength(3);
    const instances = () =>
      app.plugins
        .getStatus()
        .filter(p => p.name === TARGET)
        .map(p => p.instanceId);
    return { TARGET, app, store, svc, tag, host, savedSecrets, instances };
  }

  it('卸载包名后，全部 instanceId 与停用标记都离开；配置段与密钥默认留着，重装后照原配置启动', async () => {
    const { TARGET, app, store, svc, tag, host, savedSecrets, instances } = await bootReuser();
    const r = await svc.uninstall(TARGET);
    expect(r.ok, toSource(r.message)).toBe(true);
    await pluginsSettled(app);

    expect(instances(), '注册表不得留下 name:suffix 幽灵实例').toEqual([]);
    expect(store.getPluginConfig(TARGET)).toEqual({ slot: 'main', apiKey: { $secret: 'own' } });
    expect(store.getPluginConfig(`${TARGET}:one`)).toEqual({ slot: 'one', token: { $secret: 'shared' } });
    expect(store.getPluginConfig(`${TARGET}:two`)).toEqual({ slot: 'two' });
    expect(store.isPluginDisabled(`${TARGET}:one`), '后缀停用标记应随包卸掉').toBe(false);
    expect(savedSecrets, '密钥一个不删').toEqual([]);
    expect(host.services.use.get(tag), '枢纽上该包提供的服务应全部消失').toBeUndefined();
  });

  it('选了同时删除配置：各实例的配置段删掉，落盘后只删没人再引用的密钥', async () => {
    const { TARGET, app, store, svc, savedSecrets, instances } = await bootReuser();
    const r = await svc.uninstall(TARGET, { removeConfig: true });
    expect(r.ok, toSource(r.message)).toBe(true);
    await pluginsSettled(app);

    expect(instances()).toEqual([]);
    for (const id of [TARGET, `${TARGET}:one`, `${TARGET}:two`]) expect(store.getPluginConfig(id), id).toEqual({});
    expect(store.getPluginConfig('audit-pm-other'), '别的插件的配置段不动').toEqual({ token: { $secret: 'shared' } });
    expect(store.isPluginDisabled(`${TARGET}:one`)).toBe(false);
    expect(savedSecrets.at(-1), '别处还引用着的 shared 留下').toEqual({ shared: 's' });
  });

  it('配置文档没有要改的（没有停用标记、不删配置）就不写配置文件，配置文件的状况不影响卸载', async () => {
    const { TARGET, svc } = await bootReuser({ failConfigSave: true, disabled: false });
    const r = await svc.uninstall(TARGET);
    expect(toSource(r.message)).toContain('它的配置留在配置文件里');
  });

  it('配置文件没写成：包照样卸掉，回执写明没写成的原因，不吞掉', async () => {
    const { TARGET, app, svc, instances } = await bootReuser({ failConfigSave: true });
    const r = await svc.uninstall(TARGET);
    await pluginsSettled(app);
    expect(instances()).toEqual([]);
    expect(toSource(r)).toEqual({
      ok: true,
      message: `插件 ${TARGET} 已卸载（已从根依赖与 node_modules 移除），但配置文件没写成（写盘失败）：需要时手动删掉配置文件里它的停用标记。`,
    });
  });

  it('服务依赖者闸读运行时注册表：卸掉唯一提供者被拒，提供者保持运行', async () => {
    const PROVIDER = 'audit-pm-provider';
    const CONSUMER = 'audit-pm-consumer';
    const dep = defineService<object>('audit-pm-dep');
    const { app } = hostedApp();
    productionApps.push(app);

    await app.plugins.register(
      definePlugin({
        name: PROVIDER,
        uses: { provide },
        apply(caps) {
          caps.provide.use(dep, {});
        },
      }),
      {},
    );
    await app.plugins.register(definePlugin({ name: CONSUMER, uses: { dep }, apply() {} }), {});
    await pluginsSettled(app);
    provideLoadedSource(app);

    const { svc } = await singlePackage(app, PROVIDER, { keywords: ['aalis', 'aalis-plugin'] });

    expect(svc.serviceDependents(PROVIDER)).toEqual([CONSUMER]);
    const r = await svc.uninstall(PROVIDER);
    expect(r.ok).toBe(false);
    expect(toSource(r.message)).toContain(CONSUMER);
    expect(app.plugins.getPlugin(PROVIDER)?.state).toBe('active');
  });

  it('唯一提供者只是在等上游启动：经包清单认出它马上就提供的，照样拦下（判在等读的是当前的服务名，宿主提供的服务算在）', async () => {
    const UPSTREAM = 'audit-pm-slow-upstream';
    const PROVIDER = 'audit-pm-waiting-provider';
    const CONSUMER = 'audit-pm-waiting-consumer';
    const upstream = defineService<object>('audit-pm-upstream');
    const dep = defineService<object>('audit-pm-waiting-dep');
    const entered = deferred<void>();
    const gate = deferred<void>();
    const { app } = hostedApp();
    productionApps.push(app);
    await app.plugins.register(
      definePlugin({
        name: PROVIDER,
        uses: { provide, upstream, hostConfig },
        apply(caps) {
          caps.provide.use(dep, {});
        },
      }),
      {},
    );
    await app.plugins.register(definePlugin({ name: CONSUMER, uses: { dep }, apply() {} }), {});
    provideLoadedSource(app, { [PROVIDER]: [dep.name], [UPSTREAM]: [upstream.name] });
    const { svc } = await singlePackage(app, PROVIDER, { keywords: ['aalis', 'aalis-plugin'] });

    // 上游的激活停在闸上，放行之后才提供服务
    const registering = app.plugins.register(
      definePlugin({
        name: UPSTREAM,
        uses: { provide },
        async apply(caps) {
          entered.resolve();
          await gate.promise;
          caps.provide.use(upstream, {});
        },
      }),
      {},
    );
    try {
      await entered.promise;
      expect(app.plugins.getPlugin(PROVIDER)?.state).toBe('pending');
      expect(svc.serviceDependents(PROVIDER)).toEqual([CONSUMER]);
      const r = await svc.uninstall(PROVIDER);
      expect(r.ok).toBe(false);
      expect(toSource(r.message)).toContain(CONSUMER);
    } finally {
      gate.resolve();
      await registering;
    }
  });

  // 插件名即包名：定义名与包名不同的包发现时拒载，插件名被宿主直接登记的插件占着时发现驱动跳过同名的包，两种都没加载
  it('包没加载上（定义名与包名不同）或插件名被宿主直接登记的插件占着：回执报未加载，不指向那个插件；已加载的包重装运行中的那一版照常报已加载', async () => {
    const proj = mkdtempSync(join(tmpdir(), 'aalis-pm-taken-'));
    try {
      const rootDeps: Record<string, string> = {};
      writePlugin(proj, rootDeps, 'zz-pm-holder');

      const { app, store } = hostedApp();
      productionApps.push(app);
      const host = app.bind({ provide });
      const discovery = createPluginDiscovery(app, createNodeModulesPluginLoader(proj), store, NO_CONFIG_SYNC);
      host.provide.use(pluginSource, discovery);
      host.provide.use(defineService<object>('process'), diskProcess(proj));
      await discovery.rescan();
      await app.plugins.register(definePlugin({ name: 'zz-pm-hosted', apply() {} }), {});
      const svc = await activateMarket(app, proj);

      writePlugin(proj, rootDeps, 'zz-pm-claimant', { name: 'zz-pm-holder' });
      const claimed = await svc.install('zz-pm-claimant');
      expect(toSource(claimed)).toEqual({
        ok: false,
        message: '已装到 node_modules，但没加载上：定义的 name 是 "zz-pm-holder"，与包名不同',
      });
      // 原因是宿主的话，随回执按读者的语言出
      expect(isTextRef(claimed.message) && resolveText(claimed.message, ['en'])).toBe(
        'Installed into node_modules, but it did not load: the definition is named "zz-pm-holder", which differs from the package name',
      );
      writePlugin(proj, rootDeps, 'zz-pm-hosted');
      expect(toSource(await svc.install('zz-pm-hosted'))).toEqual({
        ok: false,
        message: '已安装 zz-pm-hosted，但宿主已直接登记了同名的插件，这个包未加载',
      });
      expect(toSource(await svc.install('zz-pm-holder@1.0.0'))).toEqual({
        ok: true,
        message: '已安装并加载：zz-pm-holder',
        plugin: 'zz-pm-holder',
      });
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });

  it('插件名由宿主直接登记的插件占着：卸载同名的包只卸包，那个插件照常运行、配置不动，回执写明', async () => {
    const proj = mkdtempSync(join(tmpdir(), 'aalis-pm-hosted-'));
    try {
      const pkg = 'zz-pm-hosted';
      writePlugin(proj, {}, pkg);

      const { app, store } = hostedApp({ plugins: { [pkg]: { token: 'keep-me' } } });
      productionApps.push(app);
      const host = app.bind({ provide });
      await app.plugins.register(definePlugin({ name: pkg, apply() {} }), { token: 'keep-me' });
      const discovery = createPluginDiscovery(app, createNodeModulesPluginLoader(proj), store, NO_CONFIG_SYNC);
      host.provide.use(pluginSource, discovery);
      const npmCalls: string[][] = [];
      host.provide.use(defineService<object>('process'), diskProcess(proj, npmCalls));
      await discovery.rescan();
      const svc = await activateMarket(app, proj);

      expect(toSource(await svc.uninstall(pkg, { removeConfig: true }))).toEqual({
        ok: true,
        message:
          `${pkg} 已卸载（已从根依赖与 node_modules 移除）。宿主直接登记了同名的插件，这个包没有加载过，` +
          '那个插件与配置文件都没有改动。',
      });
      expect(npmCalls.filter(args => args[0] === 'uninstall')).toHaveLength(1);
      await pluginsSettled(app);
      expect(app.plugins.getPlugin(pkg)?.state).toBe('active');
      expect(store.getPluginConfig(pkg)).toEqual({ token: 'keep-me' });
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });

  it('安装时另有插件在初始化：回执不等它，按新插件自己这一次初始化落定后的状态报出激活失败', async () => {
    const proj = mkdtempSync(join(tmpdir(), 'aalis-pm-inflight-'));
    try {
      const pkg = 'zz-pm-inflight';
      writePlugin(proj, {}, pkg, { apply: 'throw new Error("缺少配置项 apiKey");' });

      const { app, store } = hostedApp();
      productionApps.push(app);
      const host = app.bind({ provide });
      const discovery = createPluginDiscovery(app, createNodeModulesPluginLoader(proj), store, NO_CONFIG_SYNC);
      host.provide.use(pluginSource, discovery);
      host.provide.use(defineService<object>('process'), diskProcess(proj));
      const svc = await activateMarket(app, proj);

      // 另一个插件停在 apply 里：回执不等它。等了的话 5 秒后放行它，回执到时它就不在 activating。回执不等它时用不到这个时限，
      // 留得宽是为了机器忙时安装本身的耗时不会先到
      const entered = deferred();
      const gate = deferred();
      const holding = app.plugins.register(
        definePlugin({
          name: 'zz-pm-holder',
          async apply() {
            entered.resolve();
            await gate.promise;
          },
        }),
        {},
      );
      await entered.promise;
      const timer = setTimeout(() => gate.resolve(), 5000);
      try {
        expect(toSource(await svc.install(pkg))).toEqual({
          ok: true,
          message: `已安装 ${pkg}，但激活失败，已转为 error 态（缺少配置项 apiKey）`,
          plugin: pkg,
        });
        expect(app.plugins.getPlugin('zz-pm-holder')?.state, '回执不等别的插件').toBe('activating');
      } finally {
        clearTimeout(timer);
        gate.resolve();
        await holding;
      }
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });

  it.each([true, false])('宿主没有配置文档时卸载回执说明配置与密钥未处理，要求删除 %s', async removeConfig => {
    const app = new App({ logger: silentLogger() });
    productionApps.push(app);
    const { svc } = await singlePackage(app, 'foo', { keywords: ['aalis-plugin'] });
    const result = await svc.uninstall('foo', { removeConfig });
    expect(toSource(result)).toEqual({ ok: true, message: '插件 foo 已卸载。没有配置文档服务，未处理配置与密钥。' });
  });

  it('清单读到之后、取权限之前被删掉：停止安装，不当成原本就没有（还原时会把它删掉）', async () => {
    const { deps, execCalls } = makeHarness({ json: { [`${ROOT}/package.json`]: {} } });
    deps.fs.stat = async path => {
      throw fsError('ENOENT', String(path));
    };
    const result = await createPackageManager(deps).install('demo');
    expect(result.ok).toBe(false);
    expect(toSource(result.message)).toBe(
      `没有改动，无法保存 ${ROOT}/package.json 的回滚快照，原因是 ENOENT: ${ROOT}/package.json`,
    );
    expect(isTextRef(result.message) && resolveText(result.message, ['en'])).toBe(
      `No changes made. Could not save a rollback snapshot of ${ROOT}/package.json because of ENOENT: ${ROOT}/package.json`,
    );
    expect(execCalls.some(c => c.cmd === 'npm' && c.args[0] === 'install')).toBe(false);
  });

  it.each([false, true])('实装核对失败时分别恢复项目清单和锁文件的内容及访问权限，两者为符号链接 %s', async link => {
    const root = mkdtempSync(join(tmpdir(), 'aalis-pm-mode-'));
    try {
      const files = [
        { path: join(root, 'package.json'), mode: 0o644, content: '{}\n' },
        { path: join(root, 'package-lock.json'), mode: 0o640, content: '{"lockfileVersion":3}' },
      ];
      if (link) for (const { path } of files) symlinkSync(`${path}.target`, path);
      for (const { path, content, mode } of files) {
        writeFileSync(path, content);
        chmodSync(path, mode);
      }
      const { deps } = makeHarness();
      deps.projectRoot = () => root;
      deps.fs = nodeFs;
      const disk = diskProcess(root);
      const modesDuringInstall: number[] = [];
      deps.proc.execFile = async (cmd, args) => {
        if (cmd === 'npm' && args[0] === 'install') {
          for (const { path } of files) {
            writeFileSync(path, '{}');
            chmodSync(path, 0o600);
            modesDuringInstall.push(statSync(path).mode & 0o777);
          }
        }
        return { ...(await disk.execFile(cmd, args)), signal: null };
      };
      const result = await createPackageManager(deps).install('demo');
      expect(result.ok).toBe(false);
      expect(toSource(result.message)).toContain('demo');
      expect(modesDuringInstall).toEqual([0o600, 0o600]);
      for (const { path, content } of files) {
        expect(lstatSync(path).isSymbolicLink()).toBe(link);
        if (link) expect(readFileSync(`${path}.target`, 'utf8')).toBe(content);
      }
      expect(files.map(({ path }) => [readFileSync(path, 'utf8'), statSync(path).mode & 0o777])).toEqual(
        files.map(({ content, mode }) => [content, mode]),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('宿主不提供重启服务：更新装完，回执写明原因，包管理照常可用', async () => {
    const { app } = hostedApp();
    productionApps.push(app);
    const { svc } = await singlePackage(app, 'foo', { version: '1.0.0' });
    const r = await svc.update([{ name: 'foo', version: '1.0.1' }]);
    expect(toSource(r)).toEqual({
      ok: true,
      restarting: false,
      message:
        '已更新 foo@1.0.1，但应用无法自己重启（服务 "host-restart" 不可用（"@aalis/plugin-package-manager" 声明的依赖当前没有提供者）），手动重启后生效',
    });
    expect(toSource((await svc.update([{ name: 'foo', version: '1.0.1' }])).message)).not.toContain('正在进行中');
  });

  it('宿主提供重启服务：更新装完后请它重启一次，带上回滚凭据（来由、要还原的文件、还原后的安装命令），目录锁留到本进程退出时删，已经换成别人的不删', async () => {
    const before = process.listeners('exit');
    const { app } = hostedApp();
    productionApps.push(app);
    const host = app.bind({ provide });
    const asked: Array<{ rollback?: RestartRollback } | undefined> = [];
    host.provide.use(hostRestart, { restart: opts => void asked.push(opts) }, { exclusive: true });
    const { root, svc } = await singlePackage(app, 'foo', { version: '1.0.0' });
    const r = await svc.update([{ name: 'foo', version: '1.0.1' }]);
    expect(r.ok).toBe(true);
    expect(r.restarting).toBe(true);
    expect(asked).toHaveLength(1);
    const rollback = asked[0]?.rollback;
    expect(rollback?.reason).toBe('marketplace-update:foo@1.0.1');
    expect(rollback?.restore.map(file => file.path)).toContain(`${root}/package.json`);
    expect(rollback?.postRestore).toMatchObject({ cmd: 'npm', cwd: root });
    const lock = `${root}/.aalis-package-manager.lock`;
    expect(diskFiles.get(lock)).toBe(ownLock());
    const added = process.listeners('exit').filter(hook => !before.includes(hook));
    expect(added).toHaveLength(1);
    process.off('exit', added[0]);
    const exit = () => added[0](0);
    diskFiles.set(lock, '别的实例的');
    exit();
    expect(diskFiles.get(lock)).toBe('别的实例的');
    // 读不到的照删
    for (const mode of [0o600, 0]) {
      diskFiles.set(lock, ownLock());
      chmodSync(lock, mode);
      exit();
      expect(diskFiles.has(lock)).toBe(false);
    }
    expect(exit).not.toThrow();
  });
});

describe('registry()：安装实际使用的 npm 源', () => {
  /** 按顺序吐出 `npm config get registry` 的输出（Error 即该次执行失败），记下每次调用 */
  function withNpmConfig(outputs: Array<string | Error>) {
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const proc = {
      execFile: vi.fn(async (cmd: string, args: readonly string[], o?: { cwd?: string }): Promise<ExecResult> => {
        calls.push({ cmd, args: [...args], cwd: o?.cwd });
        const next = outputs.shift();
        if (next === undefined || next instanceof Error) throw next ?? new Error('多余的调用');
        return { stdout: next, stderr: '', code: 0 } as ExecResult;
      }),
    } as unknown as ProcessService;
    const pm = createPackageManager({ ...makeHarness().deps, proc });
    return { pm, calls };
  }

  it('在项目根执行 npm config get registry，去掉尾部斜杠；成功后缓存，不再重查', async () => {
    const { pm, calls } = withNpmConfig(['https://registry.npmmirror.com/\n']);
    expect(await pm.registry()).toBe('https://registry.npmmirror.com');
    expect(await pm.registry()).toBe('https://registry.npmmirror.com');
    expect(calls).toEqual([{ cmd: 'npm', args: ['config', 'get', 'registry'], cwd: ROOT }]);
  });

  it('查询失败时拒绝且不缓存：写认出的原因与修法，不带 npm 的整段输出；下一次调用重查', async () => {
    const { pm, calls } = withNpmConfig([new Error(NETWORK_DOWN), 'https://registry.npmjs.org/']);
    await expect(pm.registry()).rejects.toThrow(new Error(NETWORK_REASON));
    expect(await pm.registry()).toBe('https://registry.npmjs.org');
    expect(calls).toHaveLength(2);
  });

  it('接本激活的中止信号：中止即拒绝，缓存随之清掉', async () => {
    const activation = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    const proc = {
      execFile: vi.fn(
        (_cmd: string, _args: readonly string[], o?: { signal?: AbortSignal }) =>
          new Promise((_, reject) => {
            seen.push(o?.signal);
            if (o?.signal?.aborted) reject(o.signal.reason);
            o?.signal?.addEventListener('abort', () => reject(o.signal?.reason), { once: true });
          }),
      ),
    } as unknown as ProcessService;
    const pm = createPackageManager({ ...makeHarness().deps, proc, signal: activation.signal });
    const first = pm.registry().then(
      () => 'resolved',
      () => 'rejected',
    );
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    activation.abort();
    expect(await Promise.race([first, new Promise(r => setTimeout(() => r('2 秒后仍在跑'), 2000))])).toBe('rejected');
    expect(seen).toEqual([activation.signal]);
    await pm.registry().catch(() => {});
    expect(seen, '没有缓存被中止的那次：再查一遍').toHaveLength(2);
  });

  it.each(['undefined', 'https://example.invalid:bad/'])('安装源 %s 无效时拒绝并说明，下次重新查询', async url => {
    const { pm, calls } = withNpmConfig([`${url}\n`, 'https://registry.npmjs.org']);
    await expect(pm.registry()).rejects.toThrow(`npm config get registry 的输出不是 http(s) 地址："${url}"`);
    expect(await pm.registry()).toBe('https://registry.npmjs.org');
    expect(calls).toHaveLength(2);
  });
});

// ════════════════════════════════════════════════════════════
// 停用、重启与停机时打断在途的 npm
//
// npm 替身：会改安装树的那几条（install、uninstall，不带 --dry-run）先把 package.json 与锁文件改掉，再挂起到交给它的中止
// 信号断开；断开后过 exitMs 毫秒才以非零退出，退出前可以再写一遍 package.json（lateWrite）。点名的一条命令可以同样挂起
// （hangOn，整行比对），会改安装树的那几条也可以照常执行完毕（npmSucceeds）。还原写的是同一张文件表，每一步记进 log 核对次序；每条
// npm 按整行记进 commands，会改安装树的那几条启动时的两份文件记进 atStart
// ════════════════════════════════════════════════════════════

const PKG_BEFORE = '{"dependencies":{"foo":"^1.0.0"}}';
const LOCK_BEFORE = '{"lockfileVersion":3}';
const STOPPED =
  '已中止，没有生效：package.json 与锁文件已还原到操作前；node_modules 可能与它们不一致，在安装目录执行 npm install 即可对齐' +
  '（之后任何一次市场的装、卸、更新也会顺带对齐）';

function interruptibleNpm(
  root: string,
  opts: {
    lock?: boolean;
    exitMs?: number;
    lateWrite?: boolean;
    hangOn?: string;
    npmSucceeds?: boolean;
  } = {},
  files: FileTable = new Map(),
) {
  const pkgPath = `${root}/package.json`;
  const lockPath = `${root}/package-lock.json`;
  files.set(pkgPath, PKG_BEFORE);
  files.set(
    `${root}/node_modules/foo/package.json`,
    '{"name":"foo","version":"1.0.0","keywords":["aalis","aalis-plugin"]}',
  );
  if (opts.lock !== false) files.set(lockPath, LOCK_BEFORE);
  const log: string[] = [];
  const commands: string[] = [];
  const atStart: Array<Array<string | undefined>> = [];
  const signals: Array<AbortSignal | undefined> = [];
  const ok = (stdout = ''): ExecResult => ({ stdout, stderr: '', code: 0, signal: null });
  /** 挂起到 signal 断开，断开后过 exitMs 毫秒以非零退出（先跑 beforeExit）；没给 signal 就一直挂起 */
  const untilAborted = (signal: AbortSignal | undefined, beforeExit?: () => void) =>
    new Promise<never>((_, reject) => {
      signal?.addEventListener(
        'abort',
        () =>
          setTimeout(() => {
            beforeExit?.();
            reject(Object.assign(new Error('npm 被中止'), { result: { ...ok(), code: null, signal: 'SIGTERM' } }));
          }, opts.exitMs ?? 20),
        { once: true },
      );
    });
  const proc = {
    makeTempDir: async () => ({ path: '/tmp/fake-pm', uri: 'tmp:/fake-pm', cleanup: async () => {} }),
    execFile: async (cmd: string, args: readonly string[], o: { signal?: AbortSignal } = {}): Promise<ExecResult> => {
      if (cmd === '/usr/sbin/sysctl') return ok();
      // 同 process 服务的约定：启动时信号已断开就不启动
      o.signal?.throwIfAborted();
      const line = [cmd, ...args].join(' ');
      commands.push(line);
      if (line === opts.hangOn) {
        signals.push(o.signal);
        return untilAborted(o.signal);
      }
      if (cmd === 'npm' && args[0] === 'view') return ok('["aalis","aalis-plugin"]');
      if (cmd === 'npm' && (args[0] === 'install' || args[0] === 'uninstall') && !args.includes('--dry-run')) {
        atStart.push([files.get(pkgPath), files.get(lockPath)]);
        signals.push(o.signal);
        log.push(`npm ${args[0]} ${args[1]}`);
        files.set(lockPath, 'npm 改过的锁文件');
        if (opts.npmSucceeds) {
          files.set(pkgPath, '{"dependencies":{"foo":"^1.0.0","bar":"1.0.0"}}');
          files.set(
            `${root}/node_modules/bar/package.json`,
            '{"name":"bar","version":"1.0.0","keywords":["aalis-plugin"]}',
          );
          return ok();
        }
        files.set(pkgPath, 'npm 改过的 package.json');
        return untilAborted(o.signal, () => {
          if (opts.lateWrite) files.set(pkgPath, 'npm 退出之前又写了一遍的 package.json');
          log.push('npm 退出');
        });
      }
      return ok(); // npm 的预检与 config
    },
  };
  return { proc: proc as unknown as ProcessService, files, log, commands, atStart, signals, pkgPath, lockPath };
}

describe('停用、重启与停机时打断在途的 npm（中止信号接本插件这次激活）', () => {
  type FakeNpm = ReturnType<typeof interruptibleNpm>;
  /** 本插件这次激活的中止信号由用例手动断开；读写的是替身那张内存里的文件表，换上与删掉的记进它的 log（目录锁的不记） */
  function pmWith(
    fake: FakeNpm,
    overrides: Partial<PackageManagerDeps> = {},
    { lockReadError, failRename }: { lockReadError?: Error; failRename?: string } = {},
  ) {
    const activation = new AbortController();
    const h = makeHarness();
    const memory = memoryFs(fake.files);
    const fs = tapWrites(memory, (name, [path, to]) => {
      if (path.includes('.aalis-package-manager.lock')) return;
      if (name === 'rename') {
        if (to === failRename) throw fsError('EACCES', to);
        fake.log.push(`还原 ${to}`);
      }
      if (name === 'rm' && fake.files.has(path)) fake.log.push(`删掉 ${path}`);
    });
    if (lockReadError)
      fs.readFile = (async (path: string) => {
        if (path === fake.lockPath) throw lockReadError;
        return memory.readFile(path);
      }) as ProjectFs['readFile'];
    const deps: PackageManagerDeps = {
      ...h.deps,
      fs,
      proc: fake.proc,
      signal: activation.signal,
      ...overrides,
    } as PackageManagerDeps;
    return { pm: createPackageManager(deps), deps, signal: activation.signal, abort: () => activation.abort() };
  }
  /** 等替身里启动了 n 条会改安装树的 npm */
  const npmRuns = async (fake: FakeNpm, n: number) =>
    vi.waitFor(() => expect(fake.log.filter(line => line.startsWith('npm ') && line !== 'npm 退出')).toHaveLength(n));
  /** 2 秒还没落定就算阻塞：改前 npm 拿不到中止信号，会一直跑下去 */
  const settleWithin = <T>(work: false | Promise<T>) =>
    Promise.race([work, new Promise<string>(r => setTimeout(() => r('2 秒后仍在跑'), 2000))]);

  it.each([
    ['普通错误', new Error('EACCES')],
    ['含错误码', Object.assign(new Error('EACCES'), { code: 'EACCES' })],
  ] as const)('安装时锁文件读取失败（%s），保留原文件并说明原因，不启动安装', async (_, lockReadError) => {
    const fake = interruptibleNpm(ROOT);
    const { pm } = pmWith(fake, {}, { lockReadError });
    const result = await settleWithin(pm.install('bar'));
    expect(fake.log).toEqual([]);
    expect(toSource(result)).toEqual({
      ok: false,
      message: `没有改动，无法保存 ${fake.lockPath} 的回滚快照，原因是 EACCES`,
    });
    expect(fake.files.get(fake.lockPath)).toBe(LOCK_BEFORE);
  });

  it('等待锁文件快照时中止，不启动安装', async () => {
    const fake = interruptibleNpm(ROOT);
    const { pm, deps, abort } = pmWith(fake);
    const { readFile } = deps.fs;
    deps.fs.readFile = (async (path: string) => {
      if (path === fake.lockPath) abort();
      return readFile(path);
    }) as typeof readFile;
    expect(toSource(await pm.install('bar'))).toEqual({ ok: false, message: '已中止，没有改动' });
    expect(fake.log).toEqual([]);
  });

  it('更新时锁文件读取失败，回执写明没有改动，不启动正式安装', async () => {
    const fake = interruptibleNpm(ROOT);
    const { pm } = pmWith(fake, {}, { lockReadError: new Error('EACCES') });
    const result = await settleWithin(pm.update([{ name: 'foo', version: '1.0.1' }]).catch(err => `拒绝: ${err}`));
    expect(toSource(result)).toEqual({
      ok: false,
      message: `没有改动，无法保存 ${fake.lockPath} 的回滚快照，原因是 EACCES`,
    });
    expect(fake.log).toEqual([]);
  });

  it('安装：npm 改过两份文件后被打断，等它退出再还原；回执 ok 为 false，写明没有生效、怎样对齐 node_modules', async () => {
    const fake = interruptibleNpm(ROOT);
    const logged = { warn: [] as string[], error: [] as string[] };
    const { pm, abort } = pmWith(fake, {
      log: { info: () => {}, warn: msg => void logged.warn.push(msg), error: msg => void logged.error.push(msg) },
    });
    const installing = pm.install('bar');
    await npmRuns(fake, 1);
    abort();
    expect(toSource(await settleWithin(installing))).toEqual({ ok: false, message: STOPPED });
    expect(fake.signals.every(s => s?.aborted)).toBe(true);
    expect(fake.files.get(fake.pkgPath)).toBe(PKG_BEFORE);
    expect(fake.files.get(fake.lockPath)).toBe(LOCK_BEFORE);
    expect(fake.log).toEqual(['npm install bar', 'npm 退出', `还原 ${fake.pkgPath}`, `还原 ${fake.lockPath}`]);
    // 中止不是 npm 失败：不记失败，记一条 warn 写明结果
    expect(logged.error).toEqual([]);
    expect(logged.warn).toEqual([
      `npm install bar --save --no-audit --no-fund 随本插件停用被中止：${STOPPED}（安装目录 ${ROOT}）`,
    ]);
  });

  it('npm 退出之前又写了一遍 package.json：还原在它退出之后，留下的是操作前那份', async () => {
    const fake = interruptibleNpm(ROOT, { lateWrite: true, exitMs: 100 });
    const { pm, abort } = pmWith(fake);
    const installing = pm.install('bar');
    await npmRuns(fake, 1);
    abort();
    await settleWithin(installing);
    expect(fake.files.get(fake.pkgPath)).toBe(PKG_BEFORE);
  });

  it('原本没有锁文件：npm 新建的那份删掉', async () => {
    const fake = interruptibleNpm(ROOT, { lock: false });
    const { pm, abort } = pmWith(fake);
    const installing = pm.install('bar');
    await npmRuns(fake, 1);
    abort();
    expect(toSource(await settleWithin(installing))).toEqual({ ok: false, message: STOPPED });
    expect(fake.files.has(fake.lockPath)).toBe(false);
    expect(fake.files.get(fake.pkgPath)).toBe(PKG_BEFORE);
  });

  it('卸载：npm uninstall 被打断，两份文件还原，实例不卸', async () => {
    const fake = interruptibleNpm(ROOT);
    const { pm, deps, abort } = pmWith(fake);
    const removing = pm.uninstall('foo');
    await npmRuns(fake, 1);
    abort();
    expect(toSource(await settleWithin(removing))).toEqual({ ok: false, message: STOPPED });
    expect(fake.files.get(fake.pkgPath)).toBe(PKG_BEFORE);
    expect(fake.files.get(fake.lockPath)).toBe(LOCK_BEFORE);
    expect(deps.unloadPlugin).not.toHaveBeenCalled();
  });

  it('更新：真装被打断，两份文件还原，不重启', async () => {
    const fake = interruptibleNpm(ROOT);
    const { pm, deps, abort } = pmWith(fake);
    const updating = pm.update([{ name: 'foo', version: '1.0.1' }]);
    await npmRuns(fake, 1);
    abort();
    expect(toSource(await settleWithin(updating))).toEqual({ ok: false, message: STOPPED });
    expect(fake.files.get(fake.pkgPath)).toBe(PKG_BEFORE);
    expect(fake.files.get(fake.lockPath)).toBe(LOCK_BEFORE);
    expect(deps.restartApp).not.toHaveBeenCalled();
  });

  it('还没动文件就中止（npm view 途中）：回执写已中止、没有改动，不碰两份文件', async () => {
    const fake = interruptibleNpm(ROOT, { hangOn: 'npm view bar keywords --json' });
    const { pm, abort } = pmWith(fake);
    const installing = pm.install('bar');
    await vi.waitFor(() => expect(fake.signals).toHaveLength(1));
    abort();
    expect(toSource(await settleWithin(installing))).toEqual({ ok: false, message: '已中止，没有改动' });
    expect(fake.log).toEqual([]);
    expect(fake.files.get(fake.pkgPath)).toBe(PKG_BEFORE);
  });

  it('更新的预检里模拟安装的 npm 接中止信号：中止即回已中止、没有改动，之后不再跑别的命令', async () => {
    const line = 'npm install foo@1.0.1 --dry-run --no-audit --no-fund';
    const fake = interruptibleNpm(ROOT, { hangOn: line });
    const errors: string[] = [];
    const { pm, abort } = pmWith(fake, { log: { info() {}, warn() {}, error: msg => void errors.push(msg) } });
    const updating = pm.update([{ name: 'foo', version: '1.0.1' }]);
    await vi.waitFor(() => expect(fake.signals).toHaveLength(1));
    abort();
    expect(toSource(await settleWithin(updating))).toEqual({ ok: false, message: '已中止，没有改动' });
    expect(fake.log).toEqual([]);
    expect(fake.commands).toEqual([line]);
    expect(errors, '中止不是 npm 失败，不记失败').toEqual([]);
  });

  it.each([
    'package.json',
    'package-lock.json',
  ])('更新的预检正复制 %s 时中止：回已中止、没有改动，不启动 npm', async file => {
    const fake = interruptibleNpm(ROOT);
    const { pm, deps, abort } = pmWith(fake);
    const { copyFile } = deps.fs;
    deps.fs.copyFile = async (from, to) => {
      if (from === `${ROOT}/${file}`) abort();
      await copyFile(from, to);
    };
    const updating = pm.update([{ name: 'foo', version: '1.0.1' }]);
    expect(toSource(await settleWithin(updating))).toEqual({ ok: false, message: '已中止，没有改动' });
    expect(fake.log).toEqual([]);
    expect(fake.commands).toEqual([]);
  });

  it('本激活已开始关闭：新来的操作回执包管理正在停用，不跑 npm', async () => {
    const fake = interruptibleNpm(ROOT);
    const { pm, abort } = pmWith(fake);
    abort();
    for (const op of [
      () => pm.install('bar'),
      () => pm.uninstall('foo'),
      () => pm.update([{ name: 'foo', version: '1.0.1' }]),
    ]) {
      expect(toSource(await settleWithin(op()))).toEqual({ ok: false, message: '包管理正在停用' });
    }
    expect(fake.log).toEqual([]);
    expect(fake.signals).toEqual([]);
  });

  it('还原本身失败：回执照实写哪份没还原、原因，日志同样写明', async () => {
    const fake = interruptibleNpm(ROOT);
    const warned: string[] = [];
    const h = makeHarness();
    const { pm, abort } = pmWith(
      fake,
      { log: { ...h.deps.log, warn: msg => void warned.push(msg) } },
      { failRename: fake.lockPath },
    );
    const installing = pm.install('bar');
    await npmRuns(fake, 1);
    abort();
    expect(toSource(await settleWithin(installing))).toEqual({
      ok: false,
      message:
        `已中止，但这些文件没能还原到操作前，需要手动恢复：${ROOT}/package-lock.json（EACCES: ${ROOT}/package-lock.json）；` +
        'node_modules 可能与 package.json、锁文件不一致，恢复之后在安装目录执行 npm install 即可对齐',
    });
    expect(fake.files.get(fake.pkgPath)).toBe(PKG_BEFORE);
    expect(
      [...(fake.files as Map<string, string>).keys()].some(path => path.includes('.aalis-restore')),
      '没换上的临时文件删掉',
    ).toBe(false);
    expect(warned.join('\n')).toContain(`${ROOT}/package-lock.json`);
  });

  it('安装等扫描时挂在本激活信号上的监听，等完即摘掉', async () => {
    const fake = interruptibleNpm(ROOT, { npmSucceeds: true });
    const { pm, signal } = pmWith(fake, {
      rescanPlugins: async () => [],
      loaded: () => true,
      isPluginRegistered: () => true,
    });
    expect(toSource(await settleWithin(pm.install('bar')))).toMatchObject({ ok: true });
    expect(getEventListeners(signal, 'abort')).toEqual([]);
  });

  it('npm 已经执行完毕之后才中止：装上就是装上了，不还原，照常回执', async () => {
    const fake = interruptibleNpm(ROOT, { npmSucceeds: true });
    let abort = () => {};
    const { pm, abort: doAbort } = pmWith(fake, {
      rescanPlugins: async () => {
        abort();
        return [];
      },
      loaded: () => true,
      isPluginRegistered: () => true,
    });
    abort = doAbort;
    const r = await settleWithin(pm.install('bar'));
    expect(toSource(r)).toEqual({ ok: true, message: '已安装并加载：bar', plugin: 'bar' });
    expect(JSON.parse(fake.files.get(fake.pkgPath)!).dependencies.bar).toBe('1.0.0');
  });

  /**
   * 装 bar（声明为插件）时扫描一直不结束，本激活在 when 时开始关闭：开始等扫描之前，或正等着时。
   * hostHeld：插件名 bar 被宿主直接登记的插件占着
   */
  async function installWhileScanning(when: 'before' | 'during', hostHeld = false) {
    const fake = interruptibleNpm(ROOT, { npmSucceeds: true });
    const scanning = deferred();
    let abort = () => {};
    const { pm, abort: doAbort } = pmWith(fake, {
      rescanPlugins: () => {
        if (when === 'before') abort();
        scanning.resolve();
        return new Promise<string[]>(() => {});
      },
      loaded: () => false,
      isPluginRegistered: () => hostHeld,
    });
    abort = doAbort;
    const installing = pm.install('bar');
    await scanning.promise;
    if (when === 'during') abort();
    return toSource(await settleWithin(installing));
  }

  // 扫描先发现、导入，再登记：本激活开始关闭时它可能还没走到登记这一步，这个包加载不加载得上还说不准
  it.each([
    ['开始等扫描之前', 'before'],
    ['正等着扫描时', 'during'],
  ] as const)('npm 已执行完毕、扫描还没登记它，本激活在%s开始关闭：不等扫描，回 ok 并写明没等到它加载', async (_, when) => {
    expect(await installWhileScanning(when)).toEqual({
      ok: true,
      message: '已安装 bar，包管理正在停用，没等到它加载，结果以插件列表为准',
    });
  });

  it('没等到扫描结束、插件名被宿主直接登记的插件占着：扫描跳过这个包，照样报名字被占', async () => {
    expect(await installWhileScanning('during', true)).toEqual({
      ok: false,
      message: '已安装 bar，但宿主已直接登记了同名的插件，这个包未加载',
    });
  });

  it('扫描结束之后本激活才开始关闭：照扫描的结果判，声明为插件却没加载上的照样报失败', async () => {
    const fake = interruptibleNpm(ROOT, { npmSucceeds: true });
    let abort = () => {};
    const { pm, abort: doAbort } = pmWith(fake, {
      rescanPlugins: async () => [],
      loaded: () => {
        if (fake.log.length) abort();
        return false;
      },
      isPluginRegistered: () => false,
    });
    abort = doAbort;
    expect(toSource(await settleWithin(pm.install('bar')))).toMatchObject({
      ok: false,
      message: expect.stringContaining('未被加载'),
    });
  });

  describe('生产接线（App 真装载本插件）', () => {
    const PM = '@aalis/plugin-package-manager';

    /** npm 替身改的是新建的安装目录里的真文件，生产接线读写的也是它们 */
    async function bootPm(opts: Parameters<typeof interruptibleNpm>[1], setup?: (app: App) => void) {
      const { app } = hostedApp();
      productionApps.push(app);
      const root = installDir();
      const fake = interruptibleNpm(root, opts, diskFiles);
      app.bind({ provide }).provide.use(defineService<object>('process'), fake.proc);
      await activateMarket(app, root, setup);
      return { app, fake, svc: () => marketService(app) };
    }

    // npm 200ms 才退：重启等旧实例关完（清理里等 npm 退出、两份文件还原）才启动新实例
    it('安装在途时 reload 本插件：新实例的第一次 npm 晚于旧实例把两份文件还原完', async () => {
      const { app, fake, svc } = await bootPm({ exitMs: 200 });
      const first = svc().install('bar');
      await npmRuns(fake, 1);
      await app.plugins.reload(PM);
      await vi.waitFor(() => expect(app.plugins.getPlugin(PM)?.state).toBe('active'), { timeout: 3000 });
      void svc().install('baz');
      await npmRuns(fake, 2);
      expect(fake.log).toEqual(['npm install bar', 'npm 退出', 'npm install baz']);
      expect(fake.atStart, '第二次启动时两份文件已是操作前的样子').toEqual([
        [PKG_BEFORE, LOCK_BEFORE],
        [PKG_BEFORE, LOCK_BEFORE],
      ]);
      expect(toSource(await first)).toEqual({ ok: false, message: STOPPED });
    });

    // 本插件的清理等本操作落定（onDispose），rescan 等新插件这一次初始化落定、没有上限：本插件开始关时本操作就不等 rescan 了
    it('npm 已执行完毕、rescan 正等新插件初始化时 reload 本插件：重启不等新插件落定，回执写尚未激活', async () => {
      const gate = deferred();
      const applying = deferred();
      // 新装的包登记之后激活得慢；rescan 同宿主的做法，等它这一次初始化落定才返回
      const slow = definePlugin({
        name: 'bar',
        async apply() {
          applying.resolve();
          await gate.promise;
        },
      });
      const { app, svc } = await bootPm({ npmSucceeds: true }, host =>
        host.bind({ provide }).provide.use(pluginSource, {
          rescan: async () => {
            await host.plugins.register(slow);
            return ['bar'];
          },
          loaded: name => host.plugins.getPlugin(name) !== undefined,
          declaredProvides: name => (host.plugins.getStatus().some(p => p.name === name) ? [] : undefined),
          loadFailure: () => undefined,
        }),
      );
      const installing = svc().install('bar');
      await applying.promise;
      const reloaded = await settleWithin(app.plugins.reload(PM));
      gate.resolve();
      expect(reloaded).toBe(true);
      expect(toSource(await installing)).toEqual({
        ok: true,
        message: '已安装 bar，仍在激活，结果以插件列表为准',
        plugin: 'bar',
      });
    });

    it('安装在途时 app.stop()：npm 被打断，stop 兑现时两份文件已还原', async () => {
      const { app, fake, svc } = await bootPm({});
      const installing = svc().install('bar');
      await npmRuns(fake, 1);
      await app.stop();
      expect(fake.files.get(fake.pkgPath)).toBe(PKG_BEFORE);
      expect(fake.files.get(fake.lockPath)).toBe(LOCK_BEFORE);
      expect(toSource(await installing)).toEqual({ ok: false, message: STOPPED });
    });
  });
});

it('停用时等待安装源查询退出', async () => {
  const { deps } = makeHarness();
  const gate = deferred();
  const controller = new AbortController();
  deps.signal = controller.signal;
  let exited = false;
  deps.proc.execFile = async () => {
    await gate.promise;
    exited = true;
    return { stdout: 'https://example.invalid/', code: 0, stderr: '', signal: null };
  };
  const pm = createPackageManager(deps);
  const query = pm.registry();
  controller.abort();
  const stopped = pm.settled().then(() => exited);
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  await query;
  expect(await stopped).toBe(true);
});

/** 锁被占着时的回执：写明锁在哪、留下来的怎样解开 */
const busyMessage = (lock: string) =>
  `另一个实例正在改这个安装目录，稍后再试。确认没有别的实例在跑时，锁是上次留下的：删掉 ${lock} 再试`;

it('安装目录的锁拒绝另一个实例并在进程退出后回收', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-pm-lock-'));
  const lock = join(dir, '.aalis-package-manager.lock');
  const gate = deferred();
  const entered = deferred();
  const queries: string[] = [];
  /** npm 以外起过的命令 */
  const launched = new Set<string>();
  function instance(afterLink?: () => void) {
    const { deps } = makeHarness();
    deps.projectRoot = () => dir;
    deps.fs = {
      ...nodeFs,
      link: async (from, to) => {
        await nodeFs.link(from, to);
        if (to === `${lock}.reclaim`) afterLink?.();
      },
    };
    const execute = deps.proc.execFile;
    deps.proc.execFile = async (cmd, args, o) => {
      if (cmd !== 'npm') {
        launched.add(cmd);
        return { stdout: execFileSync(cmd, args, { encoding: 'utf8' }), stderr: '', code: 0, signal: null };
      }
      if (args[0] === 'view') queries.push(args[1]);
      entered.resolve();
      await gate.promise;
      return execute(cmd, args, o);
    };
    return createPackageManager(deps);
  }
  try {
    const first = instance().install('foo');
    await entered.promise;
    const owner = existsSync(lock) ? readFileSync(lock, 'utf8') : '';
    const mode = statSync(lock).mode & 0o777;
    const other = instance().install('bar');
    const busy = await Promise.race([other, new Promise<undefined>(resolve => setTimeout(resolve, 500))]);
    const kept = existsSync(lock);
    gate.resolve();
    await Promise.all([first, other]);
    expect(owner).toBe(ownLock());
    expect(mode).toBe(0o600);
    expect(toSource(busy)).toEqual({ ok: false, message: busyMessage(lock) });
    expect(kept).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
    writeFileSync(lock, `${process.pid} ${performance.timeOrigin - 1}`);
    await instance().install('reused');
    expect(queries).toEqual(['foo', 'reused']);
    expect(existsSync(lock)).toBe(false);
    // 没有进程号的不是活着的持锁者写的（断电时内容没落盘，留下空文件）
    for (const broken of ['', 'invalid']) {
      writeFileSync(lock, broken);
      await instance().install('broken');
      expect(existsSync(lock)).toBe(false);
    }
    expect(queries).toEqual(['foo', 'reused', 'broken', 'broken']);
    // 锁在而读不到：不当成留下的，也不把系统的报错原样交出去
    symlinkSync(join(dir, 'gone'), lock);
    expect(toSource((await instance().install('foo')).message)).toBe(busyMessage(lock));
    rmSync(lock);
    const child = spawnSync(process.execPath, ['-e', '']);
    const alive = `${process.ppid} ${performance.timeOrigin}`;
    const exited = `${child.pid} ${performance.timeOrigin - 1}`;
    // 1 号进程是别的用户的，给它发信号会被拒：照样算还在
    for (const held of [alive, '1 1']) {
      writeFileSync(lock, held);
      expect(toSource((await instance().install('foo')).message)).toBe(busyMessage(lock));
    }
    expect([...launched]).toEqual(process.platform === 'darwin' ? ['/usr/sbin/sysctl'] : []);
    writeFileSync(lock, exited);
    writeFileSync(`${lock}.reclaim`, alive);
    expect(toSource((await instance().install('foo')).message)).toBe(busyMessage(lock));
    expect(readFileSync(lock, 'utf8')).toBe(exited);
    rmSync(`${lock}.reclaim`);
    const lost = instance(() => writeFileSync(lock, alive));
    expect(toSource((await lost.install('foo')).message)).toBe(busyMessage(lock));
    expect(readFileSync(lock, 'utf8')).toBe(alive);
    expect(readdirSync(dir)).toEqual(['.aalis-package-manager.lock']);
    writeFileSync(lock, exited);
    writeFileSync(`${lock}.reclaim`, exited);
    const receipt = await instance().install('--bad');
    expect(toSource(receipt.message)).toContain('包名');
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(`${lock}.reclaim`)).toBe(false);
  } finally {
    gate.resolve();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 本次开机的标识，按系统自己的读法读：Linux 的 boot_id、macOS 的 kern.bootsessionuuid */
function bootId(): string {
  return process.platform === 'linux'
    ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
    : execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8' }).trim();
}

/** 本进程写下的目录锁：进程号、启动时间、开机标识、pid 命名空间 */
function ownLock(): string {
  const ns = process.platform === 'linux' ? readlinkSync('/proc/self/ns/pid') : '';
  return `${process.pid} ${performance.timeOrigin} ${bootId()} ${ns}`;
}

describe('目录锁记着 pid 命名空间（Linux 上一个容器一个）', () => {
  const LOCK = `${ROOT}/.aalis-package-manager.lock`;
  const HERE = { '/proc/sys/kernel/random/boot_id': 'boot\n', '/proc/self/ns/pid': 'pid:[1]' };
  const exited = spawnSync(process.execPath, ['-e', '']).pid;
  /** 锁里写着 held 时装一次；during 是查包时盘上那把锁的内容 */
  async function install(held: string, here: Record<string, string> = HERE) {
    const h = makeHarness({ json: { [`${ROOT}/package.json`]: {} }, text: { ...here, [LOCK]: held } });
    h.deps.platform = 'linux';
    const execute = h.deps.proc.execFile;
    let during: string | undefined;
    h.deps.proc.execFile = (cmd, args, o) => {
      during ??= h.files.get(LOCK);
      return execute(cmd, args, o);
    };
    const { message } = await createPackageManager(h.deps).install('foo');
    return { message: toSource(message), during, left: h.files.get(LOCK) };
  }

  it.each([
    ['在这边没有进程', exited],
    ['与本进程相同', process.pid],
  ])('锁是另一个容器里写下的，进程号%s：判不了持锁的还在不在，不收走', async (_, pid) => {
    const held = `${pid} 1 boot pid:[2]`;
    expect(await install(held)).toEqual({ message: busyMessage(LOCK), during: undefined, left: held });
  });

  it.each([
    ['命名空间相同', 'boot pid:[1]', HERE],
    ['电脑重启过', 'before pid:[2]', HERE],
    ['锁里没记命名空间', 'boot', HERE],
    ['读不到本次的命名空间', 'boot pid:[2]', { '/proc/sys/kernel/random/boot_id': 'boot\n' }],
  ])('%s：进程号没有进程的收走', async (_, marks, here) => {
    const { during, left } = await install(`${exited} 1 ${marks}`, here);
    expect(during).toBe(
      `${process.pid} ${performance.timeOrigin} boot ${'/proc/self/ns/pid' in here ? 'pid:[1]' : ''}`,
    );
    expect(left).toBeUndefined();
  });
});

describe('放开目录锁', () => {
  const LOCK = `${ROOT}/.aalis-package-manager.lock`;

  it('装的途中锁被人手动删掉、又给别的实例拿到：不删别人的', async () => {
    const h = makeHarness({ json: { [`${ROOT}/package.json`]: {} } });
    const execute = h.deps.proc.execFile;
    h.deps.proc.execFile = (cmd, args, o) => {
      if (args[0] === 'install') h.files.set(LOCK, '别的实例的');
      return execute(cmd, args, o);
    };
    expect((await createPackageManager(h.deps).install('foo')).ok).toBe(true);
    expect(h.files.get(LOCK)).toBe('别的实例的');
  });

  it('锁读不到（描述符用完、被别的程序独占）照样删：留下的话，本进程以后每次都当成自己还在装', async () => {
    const h = makeHarness({ json: { [`${ROOT}/package.json`]: {} } });
    const { readFile } = h.deps.fs;
    h.deps.fs.readFile = (async (path: string) => {
      if (path === LOCK) throw fsError('EMFILE', LOCK);
      return readFile(path);
    }) as ProjectFs['readFile'];
    expect((await createPackageManager(h.deps).install('foo')).ok).toBe(true);
    expect(h.files.has(LOCK)).toBe(false);
  });

  it('包装上了而锁删不掉：照实回装上了，记一条写明是哪个文件', async () => {
    const h = makeHarness({ json: { [`${ROOT}/package.json`]: {} } });
    const { rm } = h.deps.fs;
    const warn = vi.spyOn(h.deps.log, 'warn');
    h.deps.fs.rm = async (path, o) => {
      if (path === LOCK) throw fsError('EIO', LOCK);
      return rm(path, o);
    };
    expect((await createPackageManager(h.deps).install('foo')).ok).toBe(true);
    expect(warn.mock.calls).toEqual([[`目录锁没有删掉（EIO: ${LOCK}）`]]);
  });

  it('宿主受理重启之后不放开，留到本进程退出时删；没有重启的当场放开', async () => {
    const h = makeHarness({ json: { [`${ROOT}/package.json`]: { dependencies: { foo: '1.0.0' } } } });
    h.files.set(`${ROOT}/node_modules/foo/package.json`, '{"name":"foo","version":"1.0.0"}');
    const pm = createPackageManager(h.deps);
    expect((await pm.install('@scope/foo')).ok).toBe(true);
    expect(h.files.has(LOCK)).toBe(false);
    expect(h.deps.removeAtExit).not.toHaveBeenCalled();
    expect(await pm.update([{ name: 'foo', version: '1.0.1' }])).toMatchObject({ ok: true, restarting: true });
    expect(vi.mocked(h.deps.removeAtExit).mock.calls).toEqual([[LOCK, h.files.get(LOCK)]]);
  });
});

it('锁里的开机标识与本次不同（重启过）时回收，进程号被别的活进程占着也一样；同一次开机里活着的进程持锁、读不到本次的开机标识时不回收，本进程持锁时也不回收', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-pm-boot-'));
  const lock = join(dir, '.aalis-package-manager.lock');
  // PATH 里排在前面的 sysctl 不是系统自带的那个：开机标识照样按系统的读
  const bin = mkdtempSync(join(tmpdir(), 'aalis-pm-bin-'));
  writeFileSync(join(bin, 'sysctl'), '#!/bin/sh\necho other\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const queries: string[] = [];
  const install = (bootReadable = true) => {
    const { deps } = makeHarness();
    deps.projectRoot = () => dir;
    deps.fs = {
      ...nodeFs,
      readFile: (async (path: string) => {
        if (!bootReadable && path.endsWith('boot_id')) throw fsError('ENOENT', path);
        return nodeFs.readFile(path);
      }) as ProjectFs['readFile'],
    };
    const execute = deps.proc.execFile;
    deps.proc.execFile = async (cmd, args, o) => {
      if (cmd === 'npm') {
        if (args[0] === 'view') queries.push(args[1]);
        return execute(cmd, args, o);
      }
      if (!bootReadable) throw new Error('sysctl');
      return { stdout: execFileSync(cmd, args, { env, encoding: 'utf8' }), stderr: '', code: 0, signal: null };
    };
    return createPackageManager(deps).install('foo');
  };
  try {
    // 进程号是一个活着的别的进程（父进程），启动时间早于本进程
    const held = (boot: string) => `${process.ppid} ${performance.timeOrigin - 1} ${boot}`;
    writeFileSync(lock, held(bootId()));
    expect(toSource((await install()).message)).toBe(busyMessage(lock));
    writeFileSync(lock, held(`${bootId()}-before`));
    expect(toSource((await install(false)).message)).toBe(busyMessage(lock));
    writeFileSync(lock, `${process.pid} ${performance.timeOrigin} ${bootId()}`);
    expect(toSource((await install(false)).message)).toBe(busyMessage(lock));
    expect(queries).toEqual([]);
    writeFileSync(lock, held(`${bootId()}-before`));
    await install();
    expect(queries).toEqual(['foo']);
    expect(existsSync(lock)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

it.each([
  ['晚于锁里记的，是用了这个进程号的别的进程：回收', 60_000, true],
  ['早于锁里记的，是持锁的那个：不回收', -60, false],
  ['问不到：当成还在', undefined, false],
] as const)('Windows 上锁里的进程号有进程在用时看它什么时候起的，%s', async (_, after, reclaimed) => {
  const dir = installDir();
  const lock = join(dir, '.aalis-package-manager.lock');
  const { deps } = makeHarness();
  const origin = performance.timeOrigin - 1000;
  const asked: string[] = [];
  const viewed: string[] = [];
  Object.assign(deps, {
    fs: nodeFs,
    platform: 'win32',
    execPath: join(dir, 'node.exe'),
    projectRoot: () => dir,
  });
  diskFiles.set(join(dir, 'node_modules/npm/bin/npm-cli.js'), '');
  const execute = deps.proc.execFile;
  deps.proc.execFile = async (cmd, args, o) => {
    if (!cmd.endsWith('\\powershell.exe')) {
      if (args[1] === 'view') viewed.push(args[2]);
      return execute('npm', args.slice(1), o);
    }
    asked.push(args.at(-1)!);
    if (after === undefined) throw new Error('拒绝访问');
    return { stdout: `${Math.round(origin + after)}\r\n`, stderr: '', code: 0, signal: null };
  };
  writeFileSync(lock, `${process.ppid} ${origin} `);
  const { message } = await createPackageManager(deps).install('foo');
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain(`ProcessId=${process.ppid}`);
  expect(viewed).toEqual(reclaimed ? ['foo'] : []);
  if (!reclaimed) expect(toSource(message)).toBe(busyMessage(lock));
  expect(existsSync(lock)).toBe(!reclaimed);
});

it('取安装目录锁时停用则释放锁，不查询包也不安装', async () => {
  const { deps, files, execCalls } = makeHarness();
  const controller = new AbortController();
  deps.signal = controller.signal;
  const { link } = deps.fs;
  deps.fs.link = async (from, to) => {
    controller.abort();
    await link(from, to);
  };
  expect((await createPackageManager(deps).install('foo')).ok).toBe(false);
  expect(execCalls).toEqual([]);
  expect([...files.keys()]).toEqual([]);
});

describe('起 npm：Windows 上用当前的 Node 跑 npm 自己的入口脚本，不经 cmd', () => {
  const NODE = 'C:\\Program Files\\nodejs\\node.exe';
  const NPM_CLI = 'node_modules/npm/bin/npm-cli.js';
  /** Windows 上的依赖：npm 的入口脚本放在 dirs 这几个目录里，其余照 h 的 */
  function onWindows(h: Harness, dirs = ['C:\\Program Files\\nodejs'], env: Record<string, string> = {}) {
    for (const dir of dirs) h.files.set(`${dir}/${NPM_CLI}`, '');
    Object.assign(h.deps, { platform: 'win32', execPath: NODE, npmEnv: () => env });
    return h.deps;
  }
  /** cmd 会重新解释的字符都带上 */
  const ODD_ARGS = ['install', 'foo@1.0.0 & calc', 'a^b', '%PATH%', 'x y', '"quoted"', 'C:\\dir\\', '', '--save'];

  it('起的是 Node 加入口脚本，参数逐个原样', async () => {
    const deps = onWindows(makeHarness());
    expect(await npmCommand(ODD_ARGS, deps)).toEqual({
      cmd: NODE,
      args: [`C:\\Program Files\\nodejs/${NPM_CLI}`, ...ODD_ARGS],
    });
  });

  it('真起一遍：入口脚本收到的参数逐个原样', async () => {
    const dir = installDir();
    diskFiles.set(`${dir}/${NPM_CLI}`, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
    const { deps } = makeHarness();
    Object.assign(deps, { fs: nodeFs, platform: 'win32', npmEnv: () => ({ PATH: dir }) });
    const { cmd, args } = await npmCommand(ODD_ARGS, deps);
    const { stdout } = await new LocalProcessService({} as never).execFile(cmd, args);
    expect(JSON.parse(stdout)).toEqual(ODD_ARGS);
  });

  it.each(['PATH', 'Path'])('Node 旁边没有时按 %s 里的先后取第一个有的，空项不当成目录', async name => {
    const deps = onWindows(makeHarness(), ['', 'D:\\second', 'D:\\third'], {
      [name]: 'D:\\first;;D:\\second;D:\\third;',
    });
    expect((await npmCommand(['view'], deps)).args).toEqual([`D:\\second/${NPM_CLI}`, 'view']);
  });

  it('Node 旁边的先于 PATH 里的', async () => {
    const deps = onWindows(makeHarness(), ['C:\\Program Files\\nodejs', 'D:\\npm'], { PATH: 'D:\\npm' });
    expect((await npmCommand([], deps)).args).toEqual([`C:\\Program Files\\nodejs/${NPM_CLI}`]);
  });

  it('环境里有大写的 NPM_CONFIG_LEGACY_PEER_DEPS=true：交给 npm 的仍只有 false（Windows 上只差大小写的变量只留一个，留的是大写）', async () => {
    const h = makeHarness({ json: { [`${ROOT}/package.json`]: {} } });
    const deps = onWindows(h, undefined, { Path: 'C:\\x', NPM_CONFIG_LEGACY_PEER_DEPS: 'true' });
    const envs: Record<string, string | undefined>[] = [];
    const run = deps.proc.execFile;
    deps.proc.execFile = (_cmd, args, o) => {
      if (args[1] === 'install') envs.push(o!.env!);
      return run('npm', args.slice(1), o);
    };
    await createPackageManager(deps).install('foo');
    expect(envs).toEqual([{ Path: 'C:\\x', npm_config_legacy_peer_deps: 'false' }]);
  });

  it('PATH 里读不了的目录跳过，接着看下一个', async () => {
    const deps = onWindows(makeHarness(), ['D:\\good'], { PATH: 'Z:\\gone;D:\\good' });
    const { access } = deps.fs;
    deps.fs.access = async path => {
      if (String(path).startsWith('Z:')) throw fsError('EACCES', String(path));
      await access(path);
    };
    expect((await npmCommand([], deps)).args).toEqual([`D:\\good/${NPM_CLI}`]);
  });

  it('别的平台照旧起 npm', async () => {
    const { deps } = makeHarness();
    for (const platform of ['darwin', 'linux'] as const)
      expect(await npmCommand(['view'], { ...deps, platform })).toEqual({ cmd: 'npm', args: ['view'] });
  });

  it('到处都没有：装、卸、更新与查安装源都写明找不到 npm 与怎样修，不当成 npm 自己的报错；目录锁照常放开', async () => {
    const h = makeHarness({
      registered: [],
      text: {
        [`${ROOT}/package.json`]: '{"dependencies":{"foo":"^1.0.0"}}',
        [`${ROOT}/node_modules/foo/package.json`]: '{"name":"foo","version":"1.0.0","keywords":["aalis-plugin"]}',
      },
    });
    const pm = createPackageManager(onWindows(h, [], { PATH: 'D:\\bin' }));
    const zh =
      '找不到 npm：当前的 Node 所在的目录（C:\\Program Files\\nodejs）与 PATH 的各个目录里都没有 ' +
      'node_modules\\npm\\bin\\npm-cli.js。装上带 npm 的 Node.js，或把 npm 所在的目录加进 PATH，再重新启动本应用';
    const en =
      'npm was not found: neither the directory of the running Node (C:\\Program Files\\nodejs) nor any directory in PATH has ' +
      'node_modules\\npm\\bin\\npm-cli.js. Install Node.js with npm included, or add the directory that holds npm to PATH, then relaunch this application';
    const installed = await pm.install('bar');
    expect(toSource(installed)).toEqual({ ok: false, message: zh });
    expect(isTextRef(installed.message) && resolveText(installed.message, ['en'])).toBe(en);
    expect(toSource(await pm.uninstall('foo'))).toEqual({ ok: false, message: zh });
    expect(toSource(await pm.update([{ name: 'foo', version: '1.0.1' }]))).toEqual({
      ok: false,
      message: `依赖预检没跑成：${zh}`,
    });
    await expect(pm.registry()).rejects.toThrow(zh);
    expect(h.execCalls).toEqual([]);
    expect([...h.files.keys()].filter(path => path.includes('.lock'))).toEqual([]);
  });

  it('找不到之后装上了：下一次照常找到，不记着上次没有', async () => {
    const h = makeHarness({ json: { [`${ROOT}/package.json`]: {} } });
    const deps = onWindows(h, []);
    const run = deps.proc.execFile;
    deps.proc.execFile = (cmd, args, o) => run(cmd === NODE ? 'npm' : cmd, cmd === NODE ? args.slice(1) : args, o);
    const pm = createPackageManager(deps);
    expect((await pm.install('foo')).ok).toBe(false);
    onWindows(h);
    expect((await pm.install('foo')).ok).toBe(true);
  });

  /** 在 Windows 上把 foo 从 1.0.0 更新到 1.1.0；交回直接起的命令 */
  async function updateOnWindows(setup: (deps: PackageManagerDeps) => void = () => {}) {
    const h = makeHarness({
      registered: ['foo'],
      text: {
        [`${ROOT}/package.json`]: '{"dependencies":{"foo":"^1.0.0"}}',
        [`${ROOT}/node_modules/foo/package.json`]: '{"name":"foo","version":"1.0.0"}',
      },
    });
    const deps = onWindows(h);
    const launched: string[][] = [];
    const run = deps.proc.execFile;
    deps.proc.execFile = async (cmd, args, o) => {
      launched.push([cmd, args[0]]);
      return run('npm', args.slice(1), o);
    };
    setup(deps);
    return { result: await createPackageManager(deps).update([{ name: 'foo', version: '1.1.0' }]), deps, launched };
  }
  const CLI = `C:\\Program Files\\nodejs/${NPM_CLI}`;

  it('交给宿主的回滚命令是 Node 加入口脚本：宿主直接起它，不经 cmd', async () => {
    const { result, deps, launched } = await updateOnWindows();
    expect(result).toMatchObject({ ok: true, restarting: true });
    expect(new Set(launched.map(line => line.join(' ')))).toEqual(new Set([`${NODE} ${CLI}`]));
    expect(vi.mocked(deps.restartApp).mock.calls[0][0]?.postRestore).toEqual({
      cmd: NODE,
      args: [CLI, 'install', 'foo@1.0.0', '--no-save', '--no-audit', '--no-fund'],
      cwd: ROOT,
      env: deps.npmEnv(),
      display: 'npm install foo@1.0.0 --no-save --no-audit --no-fund',
    });
  });

  it('给人看的手动命令照旧写 npm install，不写 Node 与入口脚本的路径', async () => {
    const { result } = await updateOnWindows(deps => {
      const tree = '{"packages":{"node_modules/foo":{"version":"1.0.0"}}}';
      const { readFile, rename } = deps.fs;
      deps.fs.readFile = (async (path: string) =>
        path.endsWith('.package-lock.json') ? Buffer.from(tree) : readFile(path)) as typeof readFile;
      deps.fs.rename = async (from, to) => {
        if (to === `${ROOT}/package.json`) throw fsError('EIO', to);
        await rename(from, to);
      };
      deps.reloadPlugin = async () => false;
      deps.loadFailure = () => 'boom';
    });
    expect(result.ok).toBe(false);
    expect(toSource(result.message)).toContain(
      '在安装目录执行 npm install foo@1.0.0 --no-save --no-audit --no-fund 装回旧版',
    );
  });
});

it.each([
  'darwin',
  'linux',
  'win32',
] as const)('%s：装、卸、更新、还原各走一遍，起的外部命令只有 npm 与 macOS 上读开机标识的 sysctl', async platform => {
  const root = installDir();
  const projectFiles = () => ['package.json', 'package-lock.json'].map(file => diskFiles.get(`${root}/${file}`));
  diskFiles.set(`${root}/package.json`, '{"dependencies":{"foo":"^1.0.0"}}');
  diskFiles.set(`${root}/package-lock.json`, '{"lockfileVersion":3}');
  diskFiles.set(
    `${root}/node_modules/foo/package.json`,
    '{"name":"foo","version":"1.0.0","keywords":["aalis","aalis-plugin"]}',
  );
  const nodeDir = installDir();
  diskFiles.set(`${nodeDir}/node_modules/npm/bin/npm-cli.js`, '');
  const { deps } = makeHarness({ registered: ['foo'] });
  const npm = diskProcess(root);
  const launched = new Set<string>();
  Object.assign(deps, {
    fs: nodeFs,
    platform,
    projectRoot: () => root,
    npmEnv: () => ({ PATH: nodeDir }),
    proc: {
      makeTempDir: npm.makeTempDir,
      execFile: async (cmd: string, args: readonly string[]) => {
        launched.add(cmd);
        if (cmd === '/usr/sbin/sysctl') return { stdout: 'boot', stderr: '', code: 0, signal: null };
        const line = platform === 'win32' ? args.slice(1) : args;
        // 装 bad 时改了两份文件再失败
        if (line[0] === 'install' && line[1] === 'bad') {
          for (const file of ['package.json', 'package-lock.json']) writeFileSync(join(root, file), 'npm 写到一半');
          throw new Error('npm 失败');
        }
        return npm.execFile('npm', line);
      },
    },
  });
  const pm = createPackageManager(deps);
  const before = projectFiles();
  expect((await pm.install('foo@1.0.0')).ok).toBe(true);
  expect((await pm.install('bad')).ok).toBe(false);
  expect(projectFiles()).toEqual(before);
  deps.restartApp = () => {
    throw new Error('不能重启');
  };
  expect((await pm.update([{ name: 'foo', version: '1.0.1' }])).ok).toBe(true);
  expect((await pm.uninstall('foo')).ok).toBe(true);
  expect([...launched].sort()).toEqual(
    { darwin: ['/usr/sbin/sysctl', 'npm'], linux: ['npm'], win32: [process.execPath] }[platform],
  );
  expect(readdirSync(root).sort()).toEqual(['node_modules', 'package-lock.json', 'package.json']);
});

describe('Windows 上文件被别的进程短暂占着', () => {
  const MANIFEST = `${ROOT}/package.json`;
  const LOCK = `${ROOT}/.aalis-package-manager.lock`;
  /** 装 foo 时 npm 改了 package.json 再失败，要还原；fail 决定改名与删除这一次抛什么 */
  function restoring(platform: NodeJS.Platform, fail: (name: string, path: string) => string | undefined) {
    const before = '{"dependencies":{}}';
    const { deps, files } = makeHarness({ text: { [MANIFEST]: before } });
    files.set('/node/node_modules/npm/bin/npm-cli.js', '');
    const tried: string[] = [];
    Object.assign(deps, {
      platform,
      npmEnv: () => ({ PATH: '/node' }),
      fs: tapWrites(memoryFs(files), (name, shown) => {
        if (name !== 'rename' && name !== 'rm') return;
        const target = shown.at(-1)!;
        const code = fail(name, target);
        tried.push(`${name} ${target}`);
        if (code) throw fsError(code, target);
      }),
    });
    deps.proc.execFile = async (_cmd, args) => {
      if (args.includes('view')) return { stdout: '["aalis-plugin"]', stderr: '', code: 0, signal: null };
      if (args.includes('install')) {
        files.set(MANIFEST, 'npm 写到一半');
        throw new Error('npm 失败');
      }
      return { stdout: '', stderr: '', code: 0, signal: null };
    };
    const pm = createPackageManager(deps);
    const running = pm.install('foo');
    return { before, files, tried, pm, running, count: (step: string) => tried.filter(line => line === step).length };
  }
  it.each(['EPERM', 'EACCES', 'EBUSY'])('还原时改名报 %s：隔一会儿再试，换上了就算还原成', async code => {
    let left = 2;
    const { before, files, running, count } = restoring('win32', (name, path) =>
      name === 'rename' && path === MANIFEST && left-- > 0 ? code : undefined,
    );
    expect(toSource((await running).message)).not.toContain('还原失败');
    expect(files.get(MANIFEST)).toBe(before);
    expect(count(`rename ${MANIFEST}`)).toBe(3);
  });

  it('放开目录锁时删除被占着：隔一会儿再试。锁留下的话，本进程以后每次都当成自己还在装', async () => {
    let left = 2;
    const { files, running, pm, count } = restoring('win32', (name, path) =>
      name === 'rm' && path === LOCK && left-- > 0 ? 'EBUSY' : undefined,
    );
    expect(toSource((await running).message)).toContain('npm 出错：npm 失败');
    expect(count(`rm ${LOCK}`)).toBe(3);
    expect(files.has(LOCK)).toBe(false);
    expect(toSource((await pm.install('foo')).message)).toContain('npm 出错：npm 失败');
  });

  it('一直占着：试 10 次、不到 5 秒就不再试，回执写哪份没还原，临时文件删掉', async () => {
    vi.useFakeTimers();
    try {
      const { files, running, count } = restoring('win32', (name, path) =>
        name === 'rename' && path === MANIFEST ? 'EBUSY' : undefined,
      );
      const started = Date.now();
      await vi.runAllTimersAsync();
      const result = await running;
      expect(toSource(result.message)).toContain(`${MANIFEST}（EBUSY: ${MANIFEST}）`);
      expect([...files.keys()].filter(path => path.includes('.aalis-restore'))).toEqual([]);
      expect(count(`rename ${MANIFEST}`)).toBe(10);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['别的平台上这几种错误不会自己消失', 'linux', 'EACCES'],
    ['Windows 上别的错误', 'win32', 'ENOSPC'],
  ] as const)('%s：不重试', async (_, platform, code) => {
    const { running, count } = restoring(platform, (name, path) =>
      name === 'rename' && path === MANIFEST ? code : undefined,
    );
    expect(toSource((await running).message)).toContain(`${MANIFEST}（${code}: ${MANIFEST}）`);
    expect(count(`rename ${MANIFEST}`)).toBe(1);
  });

  it('回收留下的锁时改名被占着：隔一会儿再试，照样拿到', async () => {
    const exited = spawnSync(process.execPath, ['-e', '']);
    let left = 1;
    const tried: string[] = [];
    const h = makeHarness({ json: { [MANIFEST]: {} } });
    h.files.set(LOCK, `${exited.pid} 1`);
    const run = h.deps.proc.execFile;
    Object.assign(h.deps, {
      platform: 'win32',
      npmEnv: () => ({ PATH: '/node' }),
      fs: tapWrites(memoryFs(h.files), (name, shown) => {
        if (name !== 'rename' || shown[1] !== LOCK) return;
        tried.push(shown[0]);
        if (left-- > 0) throw fsError('EPERM', LOCK);
      }),
    });
    h.files.set('/node/node_modules/npm/bin/npm-cli.js', '');
    h.deps.proc.execFile = (_cmd, args, o) => run('npm', args.slice(1), o);
    expect((await createPackageManager(h.deps).install('foo')).ok).toBe(true);
    expect(tried).toEqual([`${LOCK}.reclaim`, `${LOCK}.reclaim`]);
  });
});

it('锁建不出来（如文件系统不支持硬链接）而目录里没有锁：回执写原因，不说有别的实例', async () => {
  const { deps, execCalls } = makeHarness({ json: { [`${ROOT}/package.json`]: {} } });
  deps.fs.link = async (_from, to) => {
    throw fsError('ENOTSUP', String(to));
  };
  expect(toSource((await createPackageManager(deps).install('foo')).message)).toContain('ENOTSUP');
  expect(execCalls).toEqual([]);
});

it('候选文件独占创建：名字撞上已有的文件时不当成自己的，也不装包', async () => {
  const { deps, files, execCalls } = makeHarness({ json: { [`${ROOT}/package.json`]: {} } });
  const uuid = vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000000');
  try {
    files.set(`${ROOT}/.aalis-package-manager.lock.${crypto.randomUUID()}`, 'taken');
    expect(toSource((await createPackageManager(deps).install('foo')).message)).toContain('EEXIST');
    expect(execCalls).toEqual([]);
  } finally {
    uuid.mockRestore();
  }
});
