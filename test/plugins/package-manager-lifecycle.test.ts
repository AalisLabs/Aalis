import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, onTestFinished, vi } from 'vitest';
import { network } from '../../packages/api-network/src/index.js';
import { packageManager } from '../../packages/api-package-manager/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { definePlugin, hostRestart, pluginSource, provide, services } from '../../packages/core/src/index.js';
import { createPluginDiscovery } from '../../packages/core/src/plugin-discovery.js';
import pm from '../../packages/plugin-package-manager/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp, NO_CONFIG_SYNC } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { diskFiles, type FileTable } from '../fixtures/package-manager.js';

// 读与改名照真的做，只在外面包一层，记下读到的包清单、让还原在点名的文件上失败
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, readFile: vi.fn(fs.readFile), rename: vi.fn(fs.rename) };
});
const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

// 安装目录是真目录，每个用例从头摆一遍；realpath 之后的路径与还原时写的一致
const root = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-pm-lifecycle-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const pkg = `${root}/package.json`;
const lock = `${root}/package-lock.json`;
const shrinkwrap = `${root}/npm-shrinkwrap.json`;
const hidden = `${root}/node_modules/.package-lock.json`;
const plugin = '@aalis/plugin-process-local';
const manifest = `${root}/node_modules/${plugin}/package.json`;
const tree = (version: string) => JSON.stringify({ packages: { [`node_modules/${plugin}`]: { version } } });
const versionOf = (version: string) => JSON.stringify({ name: plugin, version, keywords: ['aalis-plugin'] });
const projectFiles = (files: FileTable) => [files.get(pkg), files.get(lock)];

function upgrade(files: FileTable) {
  files.set(hidden, tree('1.0.1'));
  files.set(manifest, versionOf('1.0.1'));
}

function failAfterWrite(files: FileTable) {
  files.set(pkg, 'partial');
  files.set(lock, 'partial');
  throw new Error('ENOSPC');
}

async function boot(
  change: (files: FileTable) => void,
  {
    failRestore,
    shared,
    missingAtActivation,
  }: {
    failRestore?: string;
    /** 接着用前一个实例的安装目录，不从头摆 */
    shared?: boolean;
    missingAtActivation?: boolean;
  } = {},
) {
  const other = '@aalis/plugin-example';
  const another = `${other}:extra`;
  const { app, store } = hostedApp({
    plugins: { [other]: { mode: 'main' }, [another]: { mode: '2' } },
    disabledPlugins: [another, `${other}:inactive`],
  });
  onTestFinished(() => app.stop());
  const files = diskFiles;
  if (!shared) {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    files.set(pkg, JSON.stringify({ dependencies: { [plugin]: '^1.0.0', [other]: '^1.0.0' } }));
    files.set(lock, tree('1.0.0'));
    files.set(hidden, tree('1.0.0'));
    files.set(manifest, versionOf('1.0.0'));
    files.set(
      `${root}/node_modules/${other}/package.json`,
      JSON.stringify({ name: other, version: '1.0.0', keywords: ['aalis-plugin'] }),
    );
  }
  const host = app.bind({ provide, services });
  const restart = vi.fn();
  host.provide.use(network, { childEnv: () => ({}) } as never);
  host.provide.use(hostRestart, { restart });
  provideHostPaths(app, root);
  const versions: string[] = [];
  /** 读 manifest 读到的内容，按先后 */
  const reads: string[] = [];
  vi.mocked(readFile).mockImplementation((async (path: string) => {
    const bytes = await actual.readFile(path);
    if (path === manifest) reads.push(bytes.toString());
    return bytes;
  }) as typeof readFile);
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (to === failRestore) throw new Error('EACCES');
    await actual.rename(from, to);
  });
  const proc = {
    makeTempDir: async () => {
      const path = mkdtempSync(join(tmpdir(), 'aalis-pm-preflight-'));
      return { path, cleanup: async () => rmSync(path, { recursive: true, force: true }) };
    },
    execFile: async (cmd: string, args: string[]) => {
      if (cmd === 'npm' && ['install', 'uninstall'].includes(args[0]) && !args.includes('--dry-run')) change(files);
      return { code: 0, stdout: args[0] === 'view' ? '["aalis-plugin"]' : '', stderr: '' };
    },
  };
  const discovery = createPluginDiscovery(
    app,
    {
      discover: async () => [{ name: plugin, source: 'fixture' }],
      load: async () => {
        const v = JSON.parse(files.get(manifest)!).version;
        return definePlugin({
          name: plugin,
          uses: { provide },
          apply(caps) {
            versions.push(v);
            caps.provide.use(processService, proc as never);
          },
        });
      },
    },
    store,
    NO_CONFIG_SYNC,
  );
  host.provide.use(pluginSource, discovery);
  await discovery.loadAll();
  if (missingAtActivation) files.delete(manifest);
  await app.plugins.register(pm);
  const manager = host.services.use.get(packageManager);
  if (!manager) throw new Error('包管理没激活');
  return { app, manager, files, restart, versions, store, other, another, reads };
}

it('更新唯一的 process 提供者不能和包管理器互等', async () => {
  const { manager, files, restart } = await boot(upgrade);
  const result = await manager.update([{ name: plugin, version: '1.0.1' }]);
  expect(files.get(manifest)).toBe(versionOf('1.0.1'));
  expect(result).toMatchObject({ ok: true, restarting: true });
  expect(restart).toHaveBeenCalledOnce();
});

it('npm 在改写两份清单后报错时恢复操作前的文件', async () => {
  const { manager, files } = await boot(failAfterWrite);
  const before = projectFiles(files);
  expect((await manager.install('example')).ok).toBe(false);
  expect(projectFiles(files)).toEqual(before);
});

it('实装类型与查询不符时还原根清单和单独使用的 npm-shrinkwrap.json', async () => {
  const { manager, files } = await boot(files => {
    files.set(pkg, JSON.stringify({ dependencies: { [plugin]: '^1.2.4' } }));
    files.set(shrinkwrap, tree('1.2.4'));
    files.set(manifest, JSON.stringify({ name: plugin, version: '1.2.4', keywords: [] }));
  });
  const before = files.get(pkg);
  files.set(shrinkwrap, tree('1.0.0'));
  files.delete(lock);
  const result = await manager.install(`${plugin}@1.0.0`);
  expect(result.ok).toBe(false);
  expect(toSource(result.message)).toContain('安装结果不符');
  expect(files.get(pkg)).toBe(before);
  expect(files.get(shrinkwrap)).toBe(tree('1.0.0'));
  expect(files.has(lock)).toBe(false);
});

it.each([
  plugin,
  `${plugin}@1.2.3.canary`,
  `${plugin}@1.0.1`,
])('对运行中的插件安装 %s：不是写明运行中那一版的，在动盘之前拒绝，不重启', async spec => {
  const { manager, files, versions, restart } = await boot(upgrade);
  const before = [...projectFiles(files), files.get(manifest)];
  for (let i = 0; i < 2; i++) {
    const result = await manager.install(spec);
    expect(result.ok).toBe(false);
    expect(toSource(result.message)).toContain('运行中的版本：1.0.0');
  }
  expect([...projectFiles(files), files.get(manifest)]).toEqual(before);
  expect(restart).not.toHaveBeenCalled();
  expect(versions).toEqual(['1.0.0']);
});

it.each(['1.0.0-rc.1', '1.0.0+build'])('精确指定 %s 而实装为 1.0.0 时拒绝安装', async version => {
  const { manager } = await boot(files => {
    files.set(pkg, JSON.stringify({ dependencies: { demo: '1.0.0' } }));
    files.set(
      `${root}/node_modules/demo/package.json`,
      JSON.stringify({ name: 'demo', version: '1.0.0', keywords: ['aalis-plugin'] }),
    );
  });
  expect(toSource((await manager.install(`demo@${version}`)).message)).toContain('安装结果不符');
});

it('未加载的插件卸载并移除配置时也应清理具名实例', async () => {
  const { manager, store, other, another } = await boot(files => {
    const manifest = JSON.parse(files.get(pkg)!);
    delete manifest.dependencies['@aalis/plugin-example'];
    files.set(pkg, JSON.stringify(manifest));
  });
  const result = await manager.uninstall(other, { removeConfig: true });
  expect(result.ok).toBe(true);
  expect(store.isPluginDisabled(`${other}:inactive`)).toBe(false);
  expect({ remaining: Object.keys(store.getAll().plugins), disabled: store.isPluginDisabled(another) }).toEqual({
    remaining: [],
    disabled: false,
  });
});

it('还原失败的回执保留安装错误并列出须手动恢复的路径', async () => {
  const { manager, files } = await boot(failAfterWrite, { failRestore: lock });
  const before = files.get(pkg);
  const result = await manager.install('example');
  expect(result.ok).toBe(false);
  expect(files.get(pkg)).toBe(before);
  expect(toSource(result.message)).toMatch(/ENOSPC.*package-lock.json.*EACCES/s);
});

it.each([
  '未安装',
  '缺根依赖',
  '根依赖无效',
  '根依赖空白',
  '清单包名不符',
  '实装版本不符',
  '实装不带市场关键词',
])('安装后%s时拒绝报告成功', async issue => {
  const { manager, files } = await boot(files => {
    files.set(lock, tree('1.0.1'));
    if (issue !== '缺根依赖')
      files.set(
        pkg,
        JSON.stringify({
          dependencies: { demo: issue === '根依赖无效' ? null : issue === '根依赖空白' ? ' ' : '1.0.0' },
        }),
      );
    if (issue !== '未安装')
      files.set(
        `${root}/node_modules/demo/package.json`,
        JSON.stringify({
          name: issue === '清单包名不符' ? 'unrelated' : 'demo',
          version: issue === '实装版本不符' ? '0.9.0' : '1.0.0',
          keywords: issue === '实装不带市场关键词' ? [] : ['aalis-interface'],
        }),
      );
  });
  const before = projectFiles(files);
  const spec = issue === '实装不带市场关键词' ? 'demo' : 'demo@1.0.0';
  const result = await manager.install(spec);
  expect(result.ok).toBe(false);
  expect(toSource(result.message)).toContain('安装结果不符');
  expect(toSource(result.message)).not.toContain('还原失败');
  expect(projectFiles(files)).toEqual(before);
});

it.each(['只写入清单', '实装包名不符', '目标只在开发依赖中'])('更新后%s时还原两份清单且不重启', async issue => {
  const { manager, restart, files, reads } = await boot(files => {
    const devOnly = issue === '目标只在开发依赖中';
    files.set(pkg, JSON.stringify({ [devOnly ? 'devDependencies' : 'dependencies']: { [plugin]: '1.0.1' } }));
    files.set(lock, tree('1.0.1'));
    if (devOnly) upgrade(files);
    if (issue === '实装包名不符') files.set(manifest, JSON.stringify({ name: 'other', version: '1.0.1' }));
  });
  const before = projectFiles(files);
  expect((await manager.update([{ name: plugin, version: '1.0.1' }])).ok).toBe(false);
  expect(JSON.parse(reads.at(-1)!).version).toBe(issue === '只写入清单' ? '1.0.0' : '1.0.1');
  expect(restart).not.toHaveBeenCalled();
  expect(projectFiles(files)).toEqual(before);
});

it('根依赖没有删除时保留实例配置与停用标记', async () => {
  const { manager, store, other, another } = await boot(() => {});
  expect((await manager.uninstall(other, { removeConfig: true })).ok).toBe(false);
  expect(Object.keys(store.getAll().plugins)).toEqual([other, another]);
  expect(store.isPluginDisabled(another)).toBe(true);
});

it('安装失败时逐字节恢复带 BOM 的文件，不碰用户的同名备份', async () => {
  const { manager, files } = await boot(failAfterWrite);
  const before = `\ufeff${files.get(pkg)}`;
  files.set(pkg, before);
  files.set(`${pkg}.aalis-restore`, 'keep');
  expect((await manager.install('example')).ok).toBe(false);
  expect(files.get(`${pkg}.aalis-restore`)).toBe('keep');
  expect(files.get(pkg)).toBe(before);
});

it('package.json 与锁文件带 BOM 时照常更新，交给宿主的回滚凭据保留 BOM', async () => {
  const { manager, files, restart } = await boot(upgrade);
  const before = [pkg, lock].map(path => ({ path, content: `\ufeff${files.get(path)}` }));
  for (const { path, content } of before) files.set(path, content);
  expect((await manager.update([{ name: plugin, version: '1.0.1' }])).ok).toBe(true);
  expect(restart.mock.calls[0][0].rollback.restore).toEqual(expect.arrayContaining(before));
});

it.each([null, [], { dependencies: [] }, { dependencies: null }])('卸载后根清单结构无效时保留配置 %j', async data => {
  const { manager, store, other, another, files } = await boot(files => {
    files.set(pkg, JSON.stringify(data));
    files.set(lock, '{}');
  });
  const before = projectFiles(files);
  expect((await manager.uninstall(other, { removeConfig: true })).ok).toBe(false);
  expect(projectFiles(files)).toEqual(before);
  expect(Object.keys(store.getAll().plugins)).toEqual([other, another]);
});

it.each(['', 1])('安装时版本字段无效不报成功 %j', async version => {
  const { manager } = await boot(files => files.set(manifest, JSON.stringify({ name: plugin, version })));
  expect(toSource((await manager.install(`${plugin}@1.0.0`)).message)).toContain('安装结果不符');
});

it('宿主无法无损接收回滚内容时停止更新', async () => {
  const { manager, versions, files } = await boot(upgrade);
  writeFileSync(lock, Buffer.from([0xff]));
  const result = await manager.update([{ name: plugin, version: '1.0.1' }]);
  expect(result.ok).toBe(false);
  expect(toSource(result.message)).toContain(`无法保存 ${lock} 的回滚快照`);
  expect(files.get(manifest)).toBe(versionOf('1.0.0'));
  expect(versions).toEqual(['1.0.0']);
});

it('卸载最后一个依赖后清单可以省略 dependencies', async () => {
  const { manager, store, other } = await boot(files => files.set(pkg, '{}'));
  expect((await manager.uninstall(other, { removeConfig: true })).ok).toBe(true);
  expect(store.getAll().plugins).not.toHaveProperty(other);
});

it('更新未完全生效时随后安装也要核对运行版本', async () => {
  const { manager, versions } = await boot(upgrade);
  expect((await manager.update([{ name: plugin, version: '1.0.2' }])).ok).toBe(false);
  const result = await manager.install(`${plugin}@1.0.1`);
  expect(toSource(result.message)).toContain('运行中的版本：1.0.0');
  expect(versions).toEqual(['1.0.0']);
});

it('激活时清单缺失，认不出运行中的版本，安装一律拒绝', async () => {
  const { manager, versions } = await boot(upgrade, { missingAtActivation: true });
  for (let i = 0; i < 2; i++) {
    const result = await manager.install(`${plugin}@1.0.1`);
    expect(result.ok).toBe(false);
    expect(toSource(result.message)).toContain('运行中的版本：未知');
  }
  expect(versions).toEqual(['1.0.0']);
});

it('共享安装目录时，盘上已被换成新版，各实例仍按自身激活时的运行版本拒绝安装', async () => {
  const a = await boot(upgrade);
  const b = await boot(upgrade, { shared: true });
  upgrade(a.files);
  for (const { manager, versions } of [a, b]) {
    const result = await manager.install(`${plugin}@1.0.1`);
    expect(versions).toEqual(['1.0.0']);
    expect(result.ok).toBe(false);
    expect(toSource(result.message)).toContain('运行中的版本：1.0.0');
  }
});

it('宿主受理重启后，其他实例不能改动仍可回滚的安装目录', async () => {
  const a = await boot(upgrade);
  const b = await boot(files => files.set(pkg, '{}'), { shared: true });
  expect(await a.manager.update([{ name: plugin, version: '1.0.1' }])).toMatchObject({ ok: true, restarting: true });
  expect(a.restart.mock.calls[0][0].rollback.restore).toContainEqual({
    path: shrinkwrap,
    content: '',
    deleteIfEmpty: true,
  });
  const before = a.files.get(pkg);
  const result = await b.manager.uninstall(b.other);
  expect(result.ok).toBe(false);
  expect(toSource(result.message)).toContain('另一个实例');
  expect(a.files.get(pkg)).toBe(before);
});

it('装后核对和锁文件还原均失败时，回执写明两项原因与路径', async () => {
  const { manager } = await boot(files => files.set(lock, '{}'), { failRestore: lock });
  const result = await manager.install('demo');
  expect(result.ok).toBe(false);
  expect(toSource(result.message)).toMatch(/安装结果不符.*package-lock.json.*EACCES/s);
});

it('市场重载不把磁盘版本当成同一插件定义的运行版本', async () => {
  const { app, files, versions, reads } = await boot(upgrade);
  expect(reads).toEqual([versionOf('1.0.0')]);
  upgrade(files);
  await app.plugins.reload(pm.name);
  expect(reads).toEqual([versionOf('1.0.0')]);
  const manager = app.bind({ services }).services.use.get(packageManager)!;
  const result = await manager.install(`${plugin}@1.0.1`);
  expect(result.ok).toBe(false);
  expect(toSource(result.message)).toContain('运行中的版本：1.0.0');
  expect(versions).toEqual(['1.0.0']);
});
