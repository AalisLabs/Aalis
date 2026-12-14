import { expect, it, onTestFinished, vi } from 'vitest';
import { hostRestart } from '../../packages/api-host-restart/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { packageManager } from '../../packages/api-package-manager/src/index.js';
import { pluginSource } from '../../packages/api-plugin-source/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { definePlugin, provide, services } from '../../packages/core/src/index.js';
import { createPluginDiscovery } from '../../packages/core/src/plugin-discovery.js';
import pm from '../../packages/plugin-package-manager/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { fileBytes, marketFileCommand } from '../fixtures/package-manager.js';

const root = '/fixture';
const pkg = `${root}/package.json`;
const lock = `${root}/package-lock.json`;
const hidden = `${root}/node_modules/.package-lock.json`;
const plugin = '@aalis/plugin-process-local';
const manifest = `${root}/node_modules/${plugin}/package.json`;
const tree = (version: string) => JSON.stringify({ packages: { [`node_modules/${plugin}`]: { version } } });
const versionOf = (version: string) => JSON.stringify({ name: plugin, version, keywords: ['aalis-plugin'] });

function upgrade(files: Map<string, string>) {
  files.set(hidden, tree('1.0.1'));
  files.set(manifest, versionOf('1.0.1'));
}

function failAfterWrite(files: Map<string, string>) {
  files.set(pkg, 'partial');
  files.set(lock, 'partial');
  throw new Error('ENOSPC');
}

async function boot(change: (files: Map<string, string>) => void, failRestore?: string) {
  const other = '@aalis/plugin-example';
  const another = `${other}:extra`;
  const { app, store } = hostedApp({
    plugins: { [other]: { mode: 'main' }, [another]: { mode: '2' } },
    disabledPlugins: [another, `${other}:inactive`],
  });
  onTestFinished(() => app.stop());
  const files = new Map([
    [pkg, JSON.stringify({ dependencies: { [plugin]: '^1.0.0', [other]: '^1.0.0' } })],
    [lock, tree('1.0.0')],
    [hidden, tree('1.0.0')],
    [manifest, versionOf('1.0.0')],
  ]);
  files.set(
    `${root}/node_modules/${other}/package.json`,
    JSON.stringify({ name: other, version: '1.0.0', keywords: ['aalis-plugin'] }),
  );
  const host = app.bind({ provide, services });
  const restart = vi.fn();
  host.provide.use(network, { childEnv: () => ({}) } as never);
  host.provide.use(hostRestart, { restart });
  provideHostPaths(app, root);
  const versions: string[] = [];
  const proc = {
    makeTempDir: async () => ({ path: '/fake', cleanup: async () => {} }),
    readExternalFile: async (path: string) => fileBytes(files.get(path)),
    execFile: async (cmd: string, args: string[], opts: { input?: string | Uint8Array }) => {
      if (cmd === 'npm' && ['install', 'uninstall'].includes(args[0]) && !args.includes('--dry-run')) change(files);
      if (['mktemp', 'tee', 'ln', 'rm'].includes(cmd))
        return { code: 0, stdout: marketFileCommand(files, cmd, args, opts?.input), stderr: '' };
      if (cmd === 'mv' && args[2] === failRestore) throw new Error('EACCES');
      if (cmd === 'mv') files.set(args[2], files.get(args[1])!);
      return { code: 0, stdout: cmd === 'npm' && args[0] === 'view' ? '["aalis-plugin"]' : '', stderr: '' };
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
  );
  host.provide.use(pluginSource, discovery);
  await discovery.loadAll();
  await app.plugins.register(pm);
  const manager = host.services.use.get(packageManager);
  if (!manager) throw new Error('包管理没激活');
  return { manager, files, restart, versions, store, other, another, proc };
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
  const before = [files.get(pkg), files.get(lock)];
  expect((await manager.install('example')).ok).toBe(false);
  expect([files.get(pkg), files.get(lock)]).toEqual(before);
});

it('首次和重复安装新版本都提示重启，不主动重启宿主', async () => {
  const { manager, versions, restart } = await boot(upgrade);
  for (let i = 0; i < 2; i++) {
    const result = await manager.install(`${plugin}@1.0.1`);
    expect(result.ok).toBe(false);
    expect(toSource(result.message)).toContain('重启');
    expect(restart).not.toHaveBeenCalled();
  }
  expect(versions).toEqual(['1.0.0']);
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
  const { manager, files } = await boot(failAfterWrite, lock);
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
])('安装后%s时拒绝报告成功', async issue => {
  const { manager } = await boot(files => {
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
          keywords: ['aalis-interface'],
        }),
      );
  });
  expect((await manager.install('demo@1.0.0')).ok).toBe(false);
});

it('更新实际版本不符时不重启', async () => {
  const { manager, restart } = await boot(() => {});
  expect((await manager.update([{ name: plugin, version: '1.0.1' }])).ok).toBe(false);
  expect(restart).not.toHaveBeenCalled();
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

it('交给宿主的回滚凭据保留锁文件的 BOM', async () => {
  const { manager, files, restart } = await boot(upgrade);
  const before = `\ufeff${files.get(lock)}`;
  files.set(lock, before);
  expect((await manager.update([{ name: plugin, version: '1.0.1' }])).ok).toBe(true);
  expect(restart.mock.calls[0][0].rollback.restore).toContainEqual({ path: lock, content: before });
});

it.each([null, [], { dependencies: [] }, { dependencies: null }])('卸载后根清单结构无效时保留配置 %j', async data => {
  const { manager, store, other, another } = await boot(files => files.set(pkg, JSON.stringify(data)));
  expect((await manager.uninstall(other, { removeConfig: true })).ok).toBe(false);
  expect(Object.keys(store.getAll().plugins)).toEqual([other, another]);
});

it('更新后清单指向另一个包时不重启', async () => {
  const { manager, restart } = await boot(files =>
    files.set(manifest, JSON.stringify({ name: 'other', version: '1.0.1' })),
  );
  expect((await manager.update([{ name: plugin, version: '1.0.1' }])).ok).toBe(false);
  expect(restart).not.toHaveBeenCalled();
});

it.each(['', 1])('安装时版本字段无效不报成功 %j', async version => {
  const { manager } = await boot(files => files.set(manifest, JSON.stringify({ name: plugin, version })));
  expect(toSource((await manager.install(plugin)).message)).toContain('安装结果不符');
});

it('宿主无法无损接收回滚内容时停止更新', async () => {
  const { manager, proc, versions, files } = await boot(upgrade);
  const read = proc.readExternalFile;
  proc.readExternalFile = async path => (path === lock ? Buffer.from([0xff]) : read(path));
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
  const result = await manager.install(plugin);
  expect(toSource(result.message)).toContain('重启');
  expect(versions).toEqual(['1.0.0']);
});

it('安装前清单缺失时不把新装的版本认作运行版本', async () => {
  const { manager, files, versions } = await boot(upgrade);
  files.delete(manifest);
  for (let i = 0; i < 2; i++) {
    const result = await manager.install(plugin);
    expect(result.ok).toBe(false);
    expect(toSource(result.message)).toContain('重启');
  }
  expect(versions).toEqual(['1.0.0']);
});
