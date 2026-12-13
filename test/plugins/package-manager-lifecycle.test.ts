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
    readExternalFile: async (path: string) => Buffer.from(files.get(path)!),
    execFile: async (cmd: string, args: string[], opts: { input?: string }) => {
      if (cmd === 'npm' && args[0] === 'install' && !args.includes('--dry-run')) change(files);
      if (cmd === 'tee') files.set(args[0], opts.input!);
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
  return { manager, files, restart, versions, store, other, another };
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

it('对已有的插件装新版本时不能把旧代码报成已加载的新版', async () => {
  const { manager, versions, restart } = await boot(upgrade);
  const result = await manager.install(`${plugin}@1.0.1`);
  expect(toSource(result.message)).toContain('重启');
  expect({ ok: result.ok, running: versions.at(-1), restart: restart.mock.calls.length }).toEqual({
    ok: false,
    running: '1.0.0',
    restart: 0,
  });
});

it('未加载的插件卸载并移除配置时也应清理具名实例', async () => {
  const { manager, store, other, another } = await boot(() => {});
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
