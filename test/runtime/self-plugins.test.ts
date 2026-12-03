import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DefaultLogger } from '../../packages/core/src/index.js';
import type { PluginDescriptor, PluginLoader } from '../../packages/runtime/src/plugin-discovery.js';
import { withSelfPlugins } from '../../packages/runtime/src/self-plugins.js';

// 她写的插件放在数据目录的 self/plugins 下，宿主把它接成第二个插件来源。

const repoRoot = resolve(import.meta.dirname, '..', '..');

// 装载要看 Node 自己的模块解析，探针（test/fixtures/self-plugins-probe.ts）在真实的进程里跑一遍，这里按它交回的记录断言
describe('从 self/plugins 装载（真实子进程）', () => {
  let base: string;
  let observed: Record<string, unknown>;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-self-'));
    const probe = join(repoRoot, 'test', 'fixtures', 'self-plugins-probe.ts');
    const run = spawnSync(process.execPath, ['--import', 'tsx', probe, base], {
      cwd: repoRoot,
      encoding: 'utf-8',
      timeout: 20_000,
    });
    if (run.status !== 0) throw new Error(`探针没有跑完：${run.stderr}`);
    observed = JSON.parse(run.stdout) as Record<string, unknown>;
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('先交安装集里的插件，再交 self/plugins 下的真实子目录；符号链接的子目录不算', () => {
    expect(observed.discovered).toEqual([
      'zz-hosted',
      'zz-taken',
      'zz-entry-out',
      'zz-mine',
      'zz-module-out',
      'zz-taken',
    ]);
  });

  it('她的插件引的 @aalis 包是宿主那一份：安装集根上的，或只有宿主的插件才解析得到的；自己文件夹里那份 core 不用', () => {
    expect(observed.first).toEqual({ core: 'host', contract: 'host', priv: 'her folder', inner: 'v1' });
    expect(observed.coreIsHostCopy).toBe(true);
    expect(observed.builtin).toBe('string');
  });

  // 写 self/plugins 是要 owner 批的；里面的链接指到外面时，改链接指向的文件不经这道批准，所以不能装
  it('入口或包内引的模块经符号链接落到 self/plugins 之外的不装，原因写明落到了哪', () => {
    const refused = observed.refused as { entry: string; module: string };
    expect(refused.entry).toMatch(
      /^插件 "zz-entry-out" 的入口不在 self\/plugins 里（.*elsewhere\/out-dist\/index\.js）/,
    );
    expect(refused.module).toMatch(/引的 "\.\/outside\.js" 不在 self\/plugins 里（.*elsewhere\/outside\.js）/);
  });

  it('钩子只管 self/plugins 里的模块：安装集里的插件引同名的包，仍是它自己解析到的那份', () => {
    expect(observed.hostedSees).toBe('nested');
  });

  it('宿主的加载器一个插件也没交来时，她的插件引的 @aalis 包从安装集根上解析', () => {
    expect(observed.soloCoreIsHostCopy).toBe(true);
  });

  it('重新导入她的插件：包内文件读盘上现在的，宿主的包仍是同一份', () => {
    expect(observed.second).toEqual({ inner: 'v2', sameHostPackages: true });
  });

  it('认得出一份定义是不是从 self/plugins 导入出来的', () => {
    expect(observed.isSelf).toEqual([true, true, false]);
  });
});

describe('不在 self/plugins 里的包照旧交给宿主的加载器', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const logger = new DefaultLogger('myapp:loader');
  const desc: PluginDescriptor = { name: 'zz-hosted', source: 'mem' };
  function wrap(primary: Pick<PluginLoader, 'load' | 'reload'>) {
    const dir = mkdtempSync(join(tmpdir(), 'aalis-self-'));
    dirs.push(dir);
    return withSelfPlugins({ discover: async () => [desc], ...primary }, join(dir, 'self', 'plugins'), dir);
  }

  /** 记下被调的是哪个方法、交不出定义的假方法 */
  const recording = (calls: string[], method: string) => async (d: PluginDescriptor) => {
    calls.push(`${method} ${d.name}`);
    return null;
  };

  it('load 交给它的 load，reload 交给它的 reload；self/plugins 不存在时建出', async () => {
    const calls: string[] = [];
    const loader = wrap({ load: recording(calls, 'load'), reload: recording(calls, 'reload') });
    expect(await loader.discover(logger)).toEqual([desc]);
    await loader.load(desc, logger);
    await loader.reload?.(desc, logger);
    expect(calls).toEqual(['load zz-hosted', 'reload zz-hosted']);
  });

  it('它没有 reload 时，reload 退化为它的 load', async () => {
    const calls: string[] = [];
    const loader = wrap({ load: recording(calls, 'load') });
    await loader.reload?.(desc, logger);
    expect(calls).toEqual(['load zz-hosted']);
  });
});
