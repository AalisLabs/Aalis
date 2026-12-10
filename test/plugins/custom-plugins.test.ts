import { afterEach, describe, expect, it, vi } from 'vitest';
import { type PluginSourceService, pluginSource } from '../../packages/api-plugin-source/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import customPluginsPlugin from '../../packages/plugin-custom-plugins/src/index.js';
import { summarizeError } from '../../packages/schema-log/src/index.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// @aalis/plugin-custom-plugins：把自己的内容目录（self:/custom-plugins）交给宿主的插件来源接上，目录变了、静下来就叫宿主对一遍，
// 关掉时撤掉这个来源。认包、导入与卸下是宿主的事：这里的存储与插件来源都是替身，只看本插件何时调了什么。
// ════════════════════════════════════════════════════════════

const NAME = customPluginsPlugin.name;
const LOCAL = '/zz/data/self/custom-plugins';

const apps: App[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
});

/** `removal`：撤掉来源交回的 Promise；`addDirectory` 为 false 时插件来源不能接目录 */
async function boot(options: { removal?: Promise<void>; addDirectory?: boolean } = {}) {
  const calls: string[] = [];
  const rules: Array<(specifier: string) => boolean> = [];
  const watching = { change: undefined as (() => void) | undefined };
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  const host = app.bind({ provide });
  host.provide.use(storage, {
    mkdir: async (uri: string) => {
      calls.push(`mkdir ${uri}`);
      return uri;
    },
    resolveLocalPath: async (uri: string) => {
      calls.push(`resolve ${uri}`);
      return LOCAL;
    },
    watch: (uri: string, listener: (event: never) => void) => {
      calls.push(`watch ${uri}`);
      watching.change = () => listener(undefined as never);
      return () => void calls.push('unwatch');
    },
  } as unknown as StorageService);
  const source: Partial<PluginSourceService> = {
    addDirectory: (dir, { shared }) => {
      calls.push(`add ${dir}`);
      rules.push(shared);
      return {
        sync: async () => void calls.push('sync'),
        remove: () => {
          calls.push('remove');
          return options.removal ?? Promise.resolve();
        },
      };
    },
  };
  if (options.addDirectory === false) delete source.addDirectory;
  host.provide.use(pluginSource, source as PluginSourceService);
  await app.plugins.register(customPluginsPlugin);
  await pluginsSettled(app);
  return { app, calls, rules, change: () => watching.change?.() };
}

describe('plugin-custom-plugins', () => {
  it('激活：建出内容目录，把它的本机路径接成插件来源，监听这个目录，对一遍', async () => {
    const { app, calls } = await boot();
    expect(app.plugins.getPlugin(NAME)?.state).toBe('active');
    expect(calls).toEqual([
      'mkdir self:/custom-plugins',
      'resolve self:/custom-plugins',
      `add ${LOCAL}`,
      'watch self:/custom-plugins',
      'sync',
    ]);
  });

  it('接目录时给的规则：目录里的插件引 @aalis 打头的包（含子路径）与宿主共用一份，别的包不共用', async () => {
    const { rules } = await boot();
    const [shared] = rules;
    expect(rules).toHaveLength(1);
    const answers = (specifiers: string[]) => specifiers.map(specifier => shared?.(specifier));
    expect(answers(['@aalis/core', '@aalis/api-tools', '@aalis/api-tools/schema'])).toEqual([true, true, true]);
    expect(answers(['yaml', '@aalisx/core', '@other/aalis', 'aalis'])).toEqual([false, false, false, false]);
  });

  it('目录变了：静下来 300 毫秒才对一遍，等的时候又来变动就重新等', async () => {
    const { calls, change } = await boot();
    calls.length = 0;
    vi.useFakeTimers();
    change();
    vi.advanceTimersByTime(299);
    change();
    vi.advanceTimersByTime(299);
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(['sync']);
  });

  it('关掉：摘掉监听，排着的那一次作废，撤掉来源并等它撤完', async () => {
    let release!: () => void;
    const removal = new Promise<void>(resolve => {
      release = resolve;
    });
    const { app, calls, change } = await boot({ removal });
    calls.length = 0;
    vi.useFakeTimers();
    change();
    const disabled = app.plugins.disable(NAME);
    await vi.advanceTimersByTimeAsync(1000);
    expect([...calls].sort()).toEqual(['remove', 'unwatch']);
    expect(app.plugins.getPlugin(NAME)?.state).toBe('deactivating');
    release();
    vi.useRealTimers();
    await disabled;
    await macrotask();
    expect(app.plugins.getPlugin(NAME)?.state).toBe('disabled');
  });

  it('宿主的插件来源不能接目录：激活失败，写明原因，什么都没建', async () => {
    const { app, calls } = await boot({ addDirectory: false });
    const entry = app.plugins.getPlugin(NAME);
    expect(entry?.state).toBe('error');
    expect(summarizeError(entry?.failure)).toContain('宿主的插件来源不能从安装集之外的目录装载插件');
    expect(calls).toEqual([]);
  });
});
