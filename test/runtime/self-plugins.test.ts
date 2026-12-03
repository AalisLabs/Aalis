import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  App,
  DefaultLogger,
  definePlugin,
  type Logger,
  lifecycle,
  type PluginDefinition,
} from '../../packages/core/src/index.js';
import type { PluginDescriptor, PluginLoader } from '../../packages/runtime/src/plugin-discovery.js';
import { selfPluginSync, watchSelfPlugins, withSelfPlugins } from '../../packages/runtime/src/self-plugins.js';
import { macrotask } from '../helpers/plugins-settled.js';

// 她写的插件放在数据目录的 self/plugins 下，宿主把它接成第二个插件来源，并监听这个目录：变了就与登记对一遍。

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

// 对一遍：把 self/plugins 下现在的插件包与上一遍记下的比，按差别调三个动作。目录是真的，动作与登记情况是替身。
// 改文件时都让大小变，指纹里的修改时间在同一毫秒里写两次分不出先后
describe('self/plugins 变了之后对一遍', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aalis-self-sync-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const write = (file: string, content: string): void => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  /** 写一个插件包的包清单；入口缺省在 dist 里 */
  const manifest = (dir: string, name: string, main = 'dist/index.js'): void =>
    write(`${dir}/package.json`, JSON.stringify({ name, type: 'module', main, keywords: ['aalis-plugin'] }));
  /** 一个构建好的插件包 */
  const built = (dir: string, name: string): void => {
    manifest(dir, name);
    write(`${dir}/dist/index.js`, 'v1');
  };
  /** 记基线，交回对一遍的函数与它调过的动作。`holders`：名字 → 登记着的是不是 self/plugins 里这一份，没写的是没人登记 */
  function baseline(holders: Record<string, boolean> = {}) {
    const calls: string[] = [];
    const record = (call: string) => async () => {
      calls.push(call);
    };
    const sync = selfPluginSync(root, {
      holds: name => holders[name],
      rescan: record('rescan'),
      reload: name => record(`reload ${name}`)(),
      unload: name => record(`unload ${name}`)(),
    });
    /** 对一遍，交回这一遍调的动作 */
    return async () => {
      calls.length = 0;
      await sync();
      return [...calls].sort();
    };
  }

  it('基线之后什么都没变：不动', async () => {
    built('a', 'zz-a');
    const sync = baseline({ 'zz-a': true });
    expect(await sync()).toEqual([]);
  });

  it('新出现的包有入口、名字没人登记：热扫描，两个新包也只扫一次', async () => {
    const sync = baseline();
    built('a', 'zz-a');
    built('b', 'zz-b');
    expect(await sync()).toEqual(['rescan']);
    expect(await sync()).toEqual([]);
  });

  it('新出现的包还解析不出入口（没构建）：不动；入口出来了才热扫描', async () => {
    const sync = baseline();
    manifest('a', 'zz-a');
    write('a/src/index.ts', 'source');
    expect(await sync()).toEqual([]);
    write('a/dist/index.js', 'v1');
    expect(await sync()).toEqual(['rescan']);
  });

  it('登记着的这一份：入口所在目录里的文件或包清单变了就重新导入它；入口目录之外的文件变了不动', async () => {
    built('a', 'zz-a');
    built('b', 'zz-b');
    write('a/dist/deep/inner.js', 'v1');
    const sync = baseline({ 'zz-a': true, 'zz-b': true });
    write('a/dist/deep/inner.js', 'v2 longer');
    expect(await sync()).toEqual(['reload zz-a']);
    write('a/src/index.ts', 'source');
    expect(await sync()).toEqual([]);
    write('a/package.json', JSON.stringify({ name: 'zz-a', main: 'dist/index.js', keywords: ['aalis-plugin'], v: 2 }));
    expect(await sync()).toEqual(['reload zz-a']);
    write('a/dist/added.js', 'new file');
    write('b/dist/index.js', 'v2 longer');
    expect(await sync()).toEqual(['reload zz-a', 'reload zz-b']);
  });

  it('入口就在包根的包：包目录里的文件都算，node_modules 里的不算', async () => {
    manifest('a', 'zz-a', 'index.js');
    write('a/index.js', 'v1');
    write('a/node_modules/dep/index.js', 'v1');
    const sync = baseline({ 'zz-a': true });
    write('a/node_modules/dep/index.js', 'v2 longer');
    expect(await sync()).toEqual([]);
    write('a/lib/util.js', 'new file');
    expect(await sync()).toEqual(['reload zz-a']);
  });

  it('名字被别处来的同名插件占着：变了、删了都不动', async () => {
    built('a', 'zz-a');
    const sync = baseline({ 'zz-a': false });
    write('a/dist/index.js', 'v2 longer');
    expect(await sync()).toEqual([]);
    rmSync(join(root, 'a'), { recursive: true });
    expect(await sync()).toEqual([]);
  });

  it('文件夹删了、包清单读不出、不再是这个名字或不再声明是插件：卸下登记着的这一份', async () => {
    for (const dir of ['a', 'b', 'c', 'd']) built(dir, `zz-${dir}`);
    const sync = baseline({ 'zz-a': true, 'zz-b': true, 'zz-c': true, 'zz-d': true });
    rmSync(join(root, 'a'), { recursive: true });
    write('b/package.json', '{ 写坏了');
    manifest('c', 'zz-renamed');
    write('d/package.json', JSON.stringify({ name: 'zz-d', main: 'dist/index.js' }));
    // zz-renamed 是新名字、没人登记：热扫描
    expect(await sync()).toEqual(['rescan', 'unload zz-a', 'unload zz-b', 'unload zz-c', 'unload zz-d']);
    expect(await sync()).toEqual([]);
  });

  it('包清单里没有名字的不算', async () => {
    const sync = baseline();
    write('a/package.json', JSON.stringify({ main: 'index.js', keywords: ['aalis-plugin'] }));
    write('a/index.js', 'v1');
    expect(await sync()).toEqual([]);
  });

  it('不在了的包没人登记（上一遍就没装上）：不动', async () => {
    built('a', 'zz-a');
    const sync = baseline();
    rmSync(join(root, 'a'), { recursive: true });
    expect(await sync()).toEqual([]);
  });

  it('文件夹在但入口没了（正在构建）：不动；入口回来就重新导入', async () => {
    built('a', 'zz-a');
    const sync = baseline({ 'zz-a': true });
    rmSync(join(root, 'a', 'dist'), { recursive: true });
    expect(await sync()).toEqual([]);
    write('a/dist/index.js', 'v2 longer');
    expect(await sync()).toEqual(['reload zz-a']);
  });

  it('上一遍没装上的包变了：再热扫描', async () => {
    built('a', 'zz-a');
    const sync = baseline();
    expect(await sync()).toEqual([]);
    write('a/dist/index.js', 'v2 longer');
    expect(await sync()).toEqual(['rescan']);
  });

  it('符号链接的子目录不看', async () => {
    const sync = baseline();
    const elsewhere = mkdtempSync(join(tmpdir(), 'aalis-self-sync-'));
    try {
      writeFileSync(join(elsewhere, 'package.json'), JSON.stringify({ name: 'zz-linked', keywords: ['aalis-plugin'] }));
      writeFileSync(join(elsewhere, 'index.js'), 'v1');
      symlinkSync(elsewhere, join(root, 'linked'));
      expect(await sync()).toEqual([]);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('入口目录里有读不了的子目录（与读到一半目录没了同一条路）：不动，也不当成不在了', async () => {
    built('a', 'zz-a');
    write('a/dist/deep/inner.js', 'v1');
    const sync = baseline({ 'zz-a': true });
    /** 子目录读不了的时候对一遍 */
    const whileUnreadable = async (): Promise<string[]> => {
      chmodSync(join(root, 'a', 'dist', 'deep'), 0o000);
      try {
        return await sync();
      } finally {
        chmodSync(join(root, 'a', 'dist', 'deep'), 0o755);
      }
    };
    // 内容没变：读得了之后与原先记着的指纹比，还是没变
    expect(await whileUnreadable()).toEqual([]);
    expect(await sync()).toEqual([]);
    write('a/dist/index.js', 'v2 longer');
    expect(await whileUnreadable()).toEqual([]);
    expect(await sync()).toEqual(['reload zz-a']);
  });

  it('入口所在目录经符号链接落到包目录之外：只算包清单与入口文件，不进那个目录走', async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'aalis-self-sync-'));
    try {
      writeFileSync(join(elsewhere, 'index.js'), 'v1');
      writeFileSync(join(elsewhere, 'other.js'), 'v1');
      const sync = baseline();
      manifest('a', 'zz-a');
      symlinkSync(elsewhere, join(root, 'a', 'dist'));
      expect(await sync()).toEqual(['rescan']);
      writeFileSync(join(elsewhere, 'other.js'), 'v2 longer');
      expect(await sync()).toEqual([]);
      writeFileSync(join(elsewhere, 'index.js'), 'v2 longer');
      expect(await sync()).toEqual(['rescan']);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('给了上一遍的记录：第一遍与它比，不与调用时的样子比', async () => {
    built('a', 'zz-a');
    const calls: string[] = [];
    const sync = selfPluginSync(
      root,
      {
        holds: () => undefined,
        rescan: async () => void calls.push('rescan'),
        reload: async () => {},
        unload: async () => {},
      },
      new Map(),
    );
    await sync();
    expect(calls).toEqual(['rescan']);
  });

  it('整个目录没了：登记着的都卸下', async () => {
    built('a', 'zz-a');
    const sync = baseline({ 'zz-a': true });
    rmSync(root, { recursive: true });
    expect(await sync()).toEqual(['unload zz-a']);
  });

  it('等这一遍的动作都落定才返回', async () => {
    built('a', 'zz-a');
    let finish!: () => void;
    const sync = selfPluginSync(root, {
      holds: () => true,
      rescan: async () => {},
      reload: () => new Promise<void>(resolve => (finish = resolve)),
      unload: async () => {},
    });
    write('a/dist/index.js', 'v2 longer');
    let settled = false;
    const done = sync().then(() => {
      settled = true;
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    finish();
    await done;
    expect(settled).toBe(true);
  });
});

// 监听：目录是真的，内核实例是真的，发现驱动是替身（真的装载与模块解析由起整个宿主的集成用例看）。
// 文件变动的通知要等一会儿才到，这里按结局等，不数时间；「不动」的断言等过去抖的时长再看
describe('监听 self/plugins', () => {
  let root: string;
  const apps: App[] = [];
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-self-watch-')));
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const app of apps.splice(0)) await app.stop().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  const write = (file: string, content: string): void => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  const built = (dir: string, name: string): void => {
    write(`${dir}/package.json`, JSON.stringify({ name, main: 'dist/index.js', keywords: ['aalis-plugin'] }));
    write(`${dir}/dist/index.js`, 'v1');
  };
  /** 过了去抖的时长：这之前到的变动都已经对过 */
  const quiet = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 700));

  /**
   * 起监听，基线是空的（这时目录也是空的）。`held`：已登记、算作 self/plugins 里这一份的插件；
   * `reload`：替身的重新导入
   */
  async function watching(
    held: PluginDefinition[] = [],
    reload: (name: string) => Promise<boolean> = async () => true,
  ) {
    const errors: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn() {},
      error: (...args: unknown[]) => void errors.push(args.map(String).join(' ')),
      child: () => logger,
    };
    const app = new App({ logLevel: 'error', logger });
    apps.push(app);
    for (const definition of held) await app.plugin(definition);
    const calls: string[] = [];
    const start = (): void =>
      watchSelfPlugins(
        app,
        {
          async rescan() {
            calls.push('rescan');
            return [];
          },
          reload(name) {
            calls.push(`reload ${name}`);
            return reload(name);
          },
        },
        { dir: root, baseline: new Map(), isSelf: definition => held.includes(definition) },
      );
    return { app, calls, errors, start };
  }

  it('开始时先与加载器构造时记下的样子对一遍：冷启动期间出现的包不等下一次变动', async () => {
    const { calls, start } = await watching();
    built('a', 'zz-a');
    start();
    await macrotask();
    expect(calls).toEqual(['rescan']);
  });

  it('新出现的包：连着写的几个文件等静下来只对一遍，热扫描一次', async () => {
    const { calls, start } = await watching();
    start();
    built('a', 'zz-a');
    write('a/dist/inner.js', 'v1');
    await vi.waitFor(() => expect(calls).toEqual(['rescan']), 5000);
    await quiet();
    expect(calls).toEqual(['rescan']);
  });

  it('登记着的这一份：构建产物变了重新导入，文件夹删了卸下它的各实例；别处来的同名插件不动', async () => {
    const definition = definePlugin({ name: 'zz-a', reusable: true, apply() {} });
    const { app, calls, start } = await watching([definition]);
    await app.plugin(definition, {}, 'zz-a:second');
    await app.plugin(definePlugin({ name: 'zz-taken', apply() {} }));
    expect(app.plugins.getStatus().map(status => status.instanceId)).toEqual(['zz-a', 'zz-a:second', 'zz-taken']);
    start();
    built('taken', 'zz-taken');
    built('a', 'zz-a');
    await vi.waitFor(() => expect(calls).toEqual(['reload zz-a']), 5000);
    write('a/dist/index.js', 'v2 longer');
    await vi.waitFor(() => expect(calls).toEqual(['reload zz-a', 'reload zz-a']), 5000);
    rmSync(join(root, 'a'), { recursive: true });
    rmSync(join(root, 'taken'), { recursive: true });
    await vi.waitFor(
      () => expect(app.plugins.getStatus().map(status => status.instanceId)).toEqual(['zz-taken']),
      5000,
    );
    await quiet();
    expect(app.plugins.getStatus().map(status => status.instanceId)).toEqual(['zz-taken']);
    expect(calls).toEqual(['reload zz-a', 'reload zz-a']);
  });

  it('变动之后等静下来才对：等的时候又来了变动，先前排的那一次作废', async () => {
    const { calls, start } = await watching([definePlugin({ name: 'zz-a', apply() {} })]);
    start();
    await macrotask();
    // 接管去抖用的定时器：排过几次、还剩哪些没取消都记着，到点由这里触发。变动的通知照常到
    let scheduled = 0;
    const pending = new Map<number, () => void>();
    vi.stubGlobal('setTimeout', (fire: () => void) => {
      pending.set(++scheduled, fire);
      return scheduled;
    });
    vi.stubGlobal('clearTimeout', (id: number) => void pending.delete(id));
    /** 从调用这一刻起，等到又一次变动的通知到了（定时器又排了一次） */
    const notified = (): Promise<void> => {
      const seen = scheduled;
      return vi.waitFor(() => expect(scheduled).toBeGreaterThan(seen), 5000);
    };
    const first = notified();
    built('a', 'zz-a');
    await first;
    const second = notified();
    write('a/dist/index.js', 'v2 longer');
    await second;
    expect(pending.size).toBe(1);
    expect(calls).toEqual([]);
    for (const fire of pending.values()) fire();
    await macrotask();
    expect(calls).toEqual(['reload zz-a']);
  });

  it('一个动作失败只记下，之后的变动照常对', async () => {
    let fail = true;
    const { calls, errors, start } = await watching([definePlugin({ name: 'zz-a', apply() {} })], async () => {
      if (fail) throw new Error('导入不了');
      return true;
    });
    start();
    built('a', 'zz-a');
    await vi.waitFor(() => expect(errors).toEqual(['重新导入插件 "zz-a" 失败: Error: 导入不了']), 5000);
    fail = false;
    write('a/dist/index.js', 'v2 longer');
    await vi.waitFor(() => expect(calls).toEqual(['reload zz-a', 'reload zz-a']), 5000);
    expect(errors).toHaveLength(1);
  });

  it('各遍依次做：一遍没做完时来的变动排在它后面', async () => {
    let release!: () => void;
    const gate = new Promise<boolean>(resolve => {
      release = () => resolve(true);
    });
    const { calls, start } = await watching([definePlugin({ name: 'zz-a', apply() {} })], () => gate);
    start();
    built('a', 'zz-a');
    await vi.waitFor(() => expect(calls).toEqual(['reload zz-a']), 5000);
    write('a/dist/index.js', 'v2 longer');
    await quiet();
    expect(calls).toEqual(['reload zz-a']);
    release();
    await vi.waitFor(() => expect(calls).toEqual(['reload zz-a', 'reload zz-a']), 5000);
  });

  it('开始停机之后不再对，监听在宿主根清理时摘掉', async () => {
    /** 进程里开着的目录监听个数 */
    const watchers = (): number => process.getActiveResourcesInfo().filter(type => type === 'FSEventWrap').length;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    // 这个插件关不完的时候宿主的根还没清理，监听还在
    const slow = definePlugin({
      name: 'zz-slow',
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => gate);
      },
    });
    const { app, calls, start } = await watching();
    await app.plugin(slow);
    // 前面用例的监听关完了再数
    await vi.waitFor(() => expect(watchers()).toBe(0), 5000);
    start();
    const stopped = app.stop();
    try {
      built('a', 'zz-a');
      await quiet();
      expect(watchers()).toBeGreaterThan(0);
    } finally {
      release();
    }
    await stopped;
    await vi.waitFor(() => expect(watchers()).toBe(0), 5000);
    expect(calls).toEqual([]);
  });
});
