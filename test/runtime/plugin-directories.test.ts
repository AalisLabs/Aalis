import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { App, definePlugin, type Logger, lifecycle, type PluginDefinition } from '../../packages/core/src/index.js';
import {
  attachPluginDirectory,
  directorySync,
  withPluginDirectories,
} from '../../packages/runtime/src/plugin-directories.js';
import type { PluginDescriptor, PluginLoader } from '../../packages/runtime/src/plugin-discovery.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 安装集之外的插件目录：宿主把它接成原加载器之后的插件来源，接它的一方叫宿主把目录与登记对一遍。

const repoRoot = resolve(import.meta.dirname, '..', '..');

// 装载要看 Node 自己的模块解析，探针（test/fixtures/plugin-directories-probe.ts）在真实的进程里跑一遍，这里按它交回的记录断言
describe('从接着的目录装载（真实子进程）', () => {
  let base: string;
  let observed: Record<string, unknown>;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-plugin-dirs-'));
    const probe = join(repoRoot, 'test', 'fixtures', 'plugin-directories-probe.ts');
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

  it('先交安装集里的插件，再交目录下的真实子目录；符号链接的子目录不算', () => {
    expect(observed.discovered).toEqual([
      'zz-hosted',
      'zz-taken',
      'zz-entry-out',
      'zz-mine',
      'zz-module-out',
      'zz-taken',
    ]);
  });

  // 探针接目录时给的规则：只有 @aalis 打头的包与宿主共用
  it('规则说共用的包是宿主那一份：安装集根上的，或只有宿主的插件才解析得到的，自己文件夹里那份不用；规则说不共用的取自己文件夹里的', () => {
    expect(observed.first).toEqual({
      core: 'host',
      contract: 'host',
      priv: 'her folder',
      plain: 'her folder',
      inner: 'v1',
    });
    expect(observed.coreIsHostCopy).toBe(true);
    expect(observed.builtin).toBe('string');
  });

  it('规则只被问到包名：相对路径、绝对路径与 Node 内置模块不问', () => {
    expect(observed.asked).toEqual(['@aalis/core', '@aalis/zz-contract', 'plain-lib', 'private-lib']);
  });

  it('规则说都共用时：安装集根上有的包取宿主那一份，相对路径与包内别名照常是包内的文件', () => {
    expect(observed.solo).toEqual({ plain: 'host', inner: 'solo', aliased: 'solo' });
  });

  // 接目录的一方管得住往目录里写；里面的链接指到外面时，改链接指向的文件不经这道管束，所以不能装
  it('入口或包内引的模块经符号链接落到目录之外的不装，原因写明落到了哪', () => {
    const refused = observed.refused as { entry: string; module: string };
    expect(refused.entry).toMatch(
      /^插件 "zz-entry-out" 的入口不在 .*data\/plugins 里（.*elsewhere\/out-dist\/index\.js）/,
    );
    expect(refused.module).toMatch(/引的 "\.\/outside\.js" 不在这个目录里（.*elsewhere\/outside\.js）/);
  });

  it('钩子只管目录里的模块：安装集里的插件引同名的包，仍是它自己解析到的那份', () => {
    expect(observed.hostedSees).toBe('nested');
  });

  it('宿主的加载器一个插件也没交来时，目录里的插件引的 @aalis 包从安装集根上解析', () => {
    expect(observed.soloCoreIsHostCopy).toBe(true);
  });

  it('重新导入目录里的插件：包内文件读盘上现在的，宿主的包仍是同一份', () => {
    expect(observed.second).toEqual({ inner: 'v2', sameHostPackages: true });
  });

  it('认得出一份定义是不是从这个目录导入出来的；同一个加载器上另接的目录不认', () => {
    expect(observed.held).toEqual([true, true, false]);
    expect(observed.heldByOther).toBe(false);
  });

  it('摘掉之后发现不再看它，先前从它发现的包不再导入，它的解析钩子不再管；再接上同一个目录，先前从它导入的定义仍认得出', () => {
    const after = observed.afterDetach as { discovered: string[]; load: string; escapes: unknown };
    // 另接的那个目录还在
    expect(after.discovered).toEqual(['zz-hosted', 'zz-taken', 'zz-solo']);
    expect(after.load).toMatch(/^插件 "zz-mine" 所在的目录 .*data\/plugins 已不是插件来源，不装载$/);
    expect(after.escapes).toBe(true);
    expect(observed.heldAgain).toBe(true);
  });

  // 各组两项：目录里导入的定义、宿主的加载器导入的定义（这里它没有 stale，不受接目录、摘目录影响）
  it('目录里导入的定义：目录摘掉之后算来源撤掉了，再接上又不算', () => {
    expect(observed.stale).toEqual({ attached: [false, false], detached: [true, false], again: [false, false] });
  });
});

describe('不在接着的目录里的包照旧交给宿主的加载器', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const logger = silentLogger();
  const desc: PluginDescriptor = { name: 'zz-hosted', source: 'mem' };
  function wrap(primary: Pick<PluginLoader, 'load' | 'reload' | 'stale'>) {
    const dir = mkdtempSync(join(tmpdir(), 'aalis-plugin-dirs-'));
    dirs.push(dir);
    const loader = withPluginDirectories({ discover: async () => [desc], ...primary }, dir);
    return { loader, dir };
  }

  /** 记下被调的是哪个方法、交不出定义的假方法 */
  const recording = (calls: string[], method: string) => async (d: PluginDescriptor) => {
    calls.push(`${method} ${d.name}`);
    return null;
  };

  it('load 交给它的 load，reload 交给它的 reload；接上一个空目录不改变发现到的', async () => {
    const calls: string[] = [];
    const { loader, dir } = wrap({ load: recording(calls, 'load'), reload: recording(calls, 'reload') });
    loader.attach(dir, () => false).detach();
    loader.attach(dir, () => false);
    expect(await loader.discover(logger)).toEqual([desc]);
    await loader.load(desc, logger);
    await loader.reload?.(desc, logger);
    expect(calls).toEqual(['load zz-hosted', 'reload zz-hosted']);
  });

  it('它没有 reload 时，reload 退化为它的 load', async () => {
    const calls: string[] = [];
    const { loader } = wrap({ load: recording(calls, 'load') });
    await loader.reload?.(desc, logger);
    expect(calls).toEqual(['load zz-hosted']);
  });

  it('不是从接着的目录导入的定义，来源撤掉了没有照它的 stale 回答；它没有 stale 时算没撤掉', () => {
    const definition = definePlugin({ name: 'zz-hosted', apply() {} });
    const answers: boolean[] = [];
    for (const stale of [() => true, () => false, undefined]) {
      const { loader } = wrap({ load: recording([], 'load'), ...(stale && { stale }) });
      answers.push(loader.stale?.(definition) as boolean);
    }
    expect(answers).toEqual([true, false, false]);
  });

  it('接目录：相对路径、不存在的目录、已经接着的目录（经符号链接指到它的也算）都抛错', () => {
    const { loader, dir } = wrap({ load: recording([], 'load') });
    const none = () => false;
    expect(() => loader.attach('relative/plugins', none)).toThrow(/absolute/);
    expect(() => loader.attach(join(dir, 'missing'), none)).toThrow(/ENOENT/);
    loader.attach(dir, none);
    symlinkSync(dir, join(dir, 'alias'));
    expect(() => loader.attach(dir, none)).toThrow(/already attached/);
    expect(() => loader.attach(join(dir, 'alias'), none)).toThrow(/already attached/);
  });
});

// 对一遍：把目录下现在的插件包与上一遍记下的比，按差别调三个动作。目录是真的，动作与登记情况是替身。
// 改文件时都让大小变，指纹里的修改时间在同一毫秒里写两次分不出先后
describe('目录变了之后对一遍', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aalis-plugin-dirs-sync-'));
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
  /** 记基线，交回对一遍的函数与它调过的动作。`holders`：名字 → 登记着的是不是这个目录里这一份，没写的是没人登记 */
  function baseline(holders: Record<string, boolean> = {}) {
    const calls: string[] = [];
    const record = (call: string) => async () => {
      calls.push(call);
    };
    const sync = directorySync(root, {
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

  it('两个文件夹的包同名：算数的是排在前面的那一份（发现交出的第一份），后一份变了不动；前一份没了轮到后一份', async () => {
    built('a', 'zz-dup');
    built('b', 'zz-dup');
    const [first, second] = readdirSync(root) as [string, string];
    const sync = baseline({ 'zz-dup': true });
    write(`${second}/dist/index.js`, 'v2 longer');
    expect(await sync()).toEqual([]);
    write(`${first}/dist/index.js`, 'v2 longer');
    expect(await sync()).toEqual(['reload zz-dup']);
    rmSync(join(root, first), { recursive: true });
    expect(await sync()).toEqual(['reload zz-dup']);
    rmSync(join(root, second), { recursive: true });
    expect(await sync()).toEqual(['unload zz-dup']);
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
    const elsewhere = mkdtempSync(join(tmpdir(), 'aalis-plugin-dirs-sync-'));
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
    const elsewhere = mkdtempSync(join(tmpdir(), 'aalis-plugin-dirs-sync-'));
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
    const sync = directorySync(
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
    const sync = directorySync(root, {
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
// addDirectory 交回的句柄：目录是真的，加载器的 attach、热扫描与重新导入是替身，登记与卸下是真的 App
describe('接上的目录的句柄', () => {
  let root: string;
  const apps: App[] = [];
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-plugin-dirs-handle-')));
  });
  afterEach(async () => {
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
  const instances = (app: App): string[] => app.plugins.getStatus().map(status => status.instanceId);
  /** 接目录的一方给的规则，这一组用例不看它说什么 */
  const SHARED = (): boolean => false;

  /** 接上 root。`held`：已登记、算作从这个目录导入的插件；`reload`：替身的重新导入 */
  async function attached(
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
    const app = new App({ logger });
    apps.push(app);
    for (const definition of held) await app.plugins.register(definition);
    const calls: string[] = [];
    const rules: unknown[] = [];
    const directory = attachPluginDirectory(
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
      {
        attach: (dir, shared) => {
          rules.push(shared);
          return {
            dir,
            holds: definition => held.includes(definition),
            detach: () => void calls.push('detach'),
          };
        },
      },
      root,
      { shared: SHARED },
    );
    return { app, calls, errors, directory, rules };
  }

  it('接目录时给的规则原样交给加载器', async () => {
    const { rules } = await attached();
    expect(rules).toEqual([SHARED]);
  });

  it('第一遍把目录下现有的包都当新出现：没人登记的热扫描一次，登记着的这一份重新导入', async () => {
    built('a', 'zz-a');
    built('b', 'zz-b');
    built('c', 'zz-c');
    const { calls, directory } = await attached([definePlugin({ name: 'zz-c', apply() {} })]);
    expect(calls).toEqual([]);
    await directory.sync();
    expect([...calls].sort()).toEqual(['reload zz-c', 'rescan']);
    await directory.sync();
    expect(calls).toHaveLength(2);
  });

  it('登记着的这一份：构建产物变了重新导入，文件夹删了卸下它的各实例；别处来的同名插件不动', async () => {
    const definition = definePlugin({ name: 'zz-a', reusable: true, apply() {} });
    const { app, calls, directory } = await attached([definition]);
    await app.plugins.register(definition, {}, 'zz-a:second');
    await app.plugins.register(definePlugin({ name: 'zz-taken', apply() {} }));
    expect(instances(app)).toEqual(['zz-a', 'zz-a:second', 'zz-taken']);
    built('taken', 'zz-taken');
    built('a', 'zz-a');
    await directory.sync();
    expect(calls).toEqual(['reload zz-a']);
    write('a/dist/index.js', 'v2 longer');
    await directory.sync();
    expect(calls).toEqual(['reload zz-a', 'reload zz-a']);
    rmSync(join(root, 'a'), { recursive: true });
    rmSync(join(root, 'taken'), { recursive: true });
    await directory.sync();
    expect(instances(app)).toEqual(['zz-taken']);
    expect(calls).toEqual(['reload zz-a', 'reload zz-a']);
  });

  it('一个动作失败只记下、不拒绝，之后照常对', async () => {
    let fail = true;
    const { calls, errors, directory } = await attached([definePlugin({ name: 'zz-a', apply() {} })], async () => {
      if (fail) throw new Error('导入不了');
      return true;
    });
    built('a', 'zz-a');
    await directory.sync();
    expect(errors).toEqual(['重新导入插件 "zz-a" 失败: Error: 导入不了']);
    fail = false;
    write('a/dist/index.js', 'v2 longer');
    await directory.sync();
    expect(calls).toEqual(['reload zz-a', 'reload zz-a']);
    expect(errors).toHaveLength(1);
  });

  it('各遍依次做：一遍没做完时再调的排在它后面，看到的是那时的目录', async () => {
    let release!: () => void;
    const gate = new Promise<boolean>(resolve => {
      release = () => resolve(true);
    });
    const { calls, directory } = await attached([definePlugin({ name: 'zz-a', apply() {} })], () => gate);
    built('a', 'zz-a');
    const first = directory.sync();
    await macrotask();
    expect(calls).toEqual(['reload zz-a']);
    const second = directory.sync();
    write('a/dist/index.js', 'v2 longer');
    await macrotask();
    expect(calls).toEqual(['reload zz-a']);
    release();
    await Promise.all([first, second]);
    expect(calls).toEqual(['reload zz-a', 'reload zz-a']);
  });

  it('开始停机之后不再对', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const slow = definePlugin({
      name: 'zz-slow',
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => gate);
      },
    });
    const { app, calls, directory } = await attached();
    await app.plugins.register(slow);
    built('a', 'zz-a');
    const stopped = app.stop();
    try {
      await directory.sync();
      expect(calls).toEqual([]);
    } finally {
      release();
    }
    await stopped;
  });

  it('remove 当即摘掉目录、卸下从它装载的各实例并等它们关完，别处来的不动；之后再调 sync 不对', async () => {
    let closing!: () => void;
    const closed = new Promise<void>(resolve => {
      closing = resolve;
    });
    const mine = definePlugin({
      name: 'zz-a',
      reusable: true,
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => closed);
      },
    });
    const { app, calls, directory } = await attached([mine]);
    await app.plugins.register(mine, {}, 'zz-a:second');
    await app.plugins.register(definePlugin({ name: 'zz-other', apply() {} }));
    let removed = false;
    const removing = directory.remove().then(() => {
      removed = true;
    });
    expect(calls).toEqual(['detach']);
    await macrotask();
    // 在卸，还没关完
    expect(app.plugins.getPlugin('zz-a')?.state).toBe('deactivating');
    expect(removed).toBe(false);
    closing();
    await removing;
    expect(instances(app)).toEqual(['zz-other']);
    built('a', 'zz-a');
    await directory.sync();
    expect(calls).toEqual(['detach']);
  });

  it('remove 时在途的那一遍正等着一个初始化还没返回的插件：把它卸下，那一遍随之落定', async () => {
    // 初始化等到本激活被拿下才返回
    const hung = definePlugin({
      name: 'zz-hung',
      uses: { lifecycle },
      apply: ({ lifecycle }) =>
        new Promise<void>(resolve => lifecycle.use.signal.addEventListener('abort', () => resolve())),
    });
    const { app } = await attached();
    const held: PluginDefinition[] = [hung];
    const stuck = attachPluginDirectory(
      app,
      {
        async rescan() {
          await app.plugins.register(hung);
          return [];
        },
        reload: async () => true,
      },
      { attach: dir => ({ dir, holds: definition => held.includes(definition), detach() {} }) },
      root,
      { shared: SHARED },
    );
    built('a', 'zz-hung');
    const syncing = stuck.sync();
    await macrotask();
    expect(app.plugins.getPlugin('zz-hung')?.state).toBe('activating');
    await stuck.remove();
    await syncing;
    expect(instances(app)).toEqual([]);
  });

  // 那一遍里已经导入、还没登记的，由发现驱动在登记前问加载器、丢掉（见 plugin-discovery 的用例），这里不必等它
  it('remove 不等在途的那一遍：从这个目录装载的卸完就交回', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const { app } = await attached();
    const directory = attachPluginDirectory(
      app,
      {
        // 那一遍卡着不落定（如同一批里一个不相干的插件初始化不返回）
        async rescan() {
          await gate;
          return [];
        },
        reload: async () => true,
      },
      { attach: dir => ({ dir, holds: () => false, detach() {} }) },
      root,
      { shared: SHARED },
    );
    built('a', 'zz-a');
    const syncing = directory.sync();
    await macrotask();
    let removed = false;
    void directory.remove().then(() => {
      removed = true;
    });
    await macrotask();
    expect(removed).toBe(true);
    release();
    await syncing;
  });
});
