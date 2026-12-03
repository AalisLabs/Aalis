import { type Dirent, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, watch } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { declaresPlugin } from '@aalis/api-plugin-source';
import { type App, type Logger, lifecycle, type PluginDefinition } from '@aalis/core';
import { assertAbsolute } from './data-dir.js';
import { importPluginDefinition, packageEntry } from './node-modules-loader.js';
import {
  moduleDefinitionOf,
  type PluginDescriptor,
  type PluginDiscovery,
  type PluginLoader,
} from './plugin-discovery.js';
import { discoverPluginPackages } from './providers.js';

// ============================================================
// self-plugins —— 数据目录 self/plugins 下的插件
//
// 这个目录下每个真实的子目录是一个插件包，写在数据目录里、不经安装集：认法与别处相同（包清单带 aalis-plugin 关键词，
// 入口按 import() 的规则解析）。宿主把它接成原加载器之后的第二个来源，并监听这个目录：新出现的装载，构建产物变了的
// 重新导入，不在了的卸下。
// ============================================================

/** self/plugins 下认得出的插件包：名字 → 指纹（{@link fingerprint}） */
type Prints = Map<string, string | undefined>;

interface SelfPluginLoader extends PluginLoader {
  /** self/plugins 的真实路径 */
  readonly dir: string;
  /** 构造时 self/plugins 下各插件包的指纹，早于第一次发现 */
  readonly baseline: Prints;
  /** 这份定义是不是从 self/plugins 导入出来的 */
  isSelf(definition: PluginDefinition): boolean;
}

/**
 * 在 `primary` 之后接上 `selfDir`（数据目录的 self/plugins，不存在时建出）下的插件包。
 *
 * - `discover()`：先 `primary` 的，再 `selfDir` 下的。插件名已被前一份占着的由发现驱动跳过，所以装进安装集的包不会被
 *   `selfDir` 下同名的包顶掉。
 * - `selfDir` 下的包引 `@aalis/` 打头的包时，解析到宿主那一份：登记一个模块解析钩子，发起导入的模块在 `selfDir` 里时，
 *   依次从安装集目录、`primary` 上一次发现的各插件包目录解析，第一个解析得出的算数（契约包往往只是各插件的依赖，从安装集
 *   根上解析不到），都解析不到才照常解析。于是包自己文件夹里即使另装了一份 `@aalis/core` 也用不到，进程里仍只有宿主那
 *   一份，导入前不必再核对；别的依赖照常取包自己文件夹里的。
 * - 只装真实路径落在 `selfDir` 里的模块：符号链接的子目录不收；入口、或这里的模块引的文件经符号链接落到外面的，导入失败
 *   （模块的地址是解开符号链接之后的）。写 `selfDir` 是受管的，链接指向的地方不是：装了它，往那里写就绕过了这道管束，
 *   落到外面的模块引 `@aalis/` 包也不再经上面那条解析。Node 内置模块与宿主的 `@aalis/` 包不在此限。
 *
 * @param appDir 安装集目录
 */
export function withSelfPlugins(primary: PluginLoader, selfDir: string, appDir: string): SelfPluginLoader {
  assertAbsolute('Self plugins directory', selfDir);
  mkdirSync(selfDir, { recursive: true });
  const root = realpathSync(selfDir);
  const rootUrl = `${pathToFileURL(root).href}/`;
  /** 宿主解析 `@aalis/` 包的位置，上一次 discover 时定下 */
  let anchors: string[] = [];
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!context.parentURL?.startsWith(rootUrl)) return nextResolve(specifier, context);
      if (specifier.startsWith('@aalis/')) {
        for (const parentURL of anchors) {
          try {
            return nextResolve(specifier, { ...context, parentURL });
          } catch {
            // 这个位置解析不到，试下一个
          }
        }
      }
      const result = nextResolve(specifier, context);
      if (result.url.startsWith('file:') && !result.url.startsWith(rootUrl)) {
        throw new Error(
          `self/plugins 里的模块 ${fileURLToPath(context.parentURL)} 引的 "${specifier}" 不在 self/plugins 里（${fileURLToPath(result.url)}），不装载`,
        );
      }
      return result;
    },
  });

  const own = new WeakSet<PluginDescriptor>();
  const imported = new WeakSet<PluginDefinition>();
  const importOwn = async (desc: PluginDescriptor, logger: Logger, fresh: boolean) => {
    const entry = realpathSync(desc.source);
    if (!pathToFileURL(entry).href.startsWith(rootUrl)) {
      throw new Error(`插件 "${desc.name}" 的入口不在 self/plugins 里（${entry}），不装载`);
    }
    const definition = await importPluginDefinition(desc, undefined, logger, fresh);
    if (definition) imported.add(definition);
    return definition;
  };

  return {
    dir: root,
    baseline: scan(root),
    async discover(logger) {
      const hosted = await primary.discover(logger);
      anchors = [appDir, ...hosted.flatMap(d => (typeof d.metadata?.dir === 'string' ? [d.metadata.dir] : []))].map(
        dir => pathToFileURL(join(dir, 'package.json')).href,
      );
      const mine = await discoverPluginPackages(root, logger, false);
      for (const desc of mine) own.add(desc);
      return [...hosted, ...mine];
    },
    load: (desc, logger) => (own.has(desc) ? importOwn(desc, logger, false) : primary.load(desc, logger)),
    reload: (desc, logger) =>
      own.has(desc)
        ? importOwn(desc, logger, true)
        : primary.reload
          ? primary.reload(desc, logger)
          : primary.load(desc, logger),
    isSelf: definition => imported.has(definition),
  };
}

/** 对一遍时要问的与要做的 */
interface SelfPluginActions {
  /** 这个名字登记着的是不是 self/plugins 里这一份；别处来的同名插件占着时为 false，没有登记时为 undefined */
  holds(name: string): boolean | undefined;
  rescan(): Promise<unknown>;
  reload(name: string): Promise<unknown>;
  unload(name: string): Promise<unknown>;
}

/**
 * 一个包的指纹：包清单，加上入口所在目录里（不进 node_modules）每个文件的路径、修改时间与大小。入口在 dist 里的包，
 * 构建产物变了指纹才变；入口就在包根的，整个包目录都算。入口解析不出、读到一半目录没了（都是正在构建）时为 undefined
 */
function fingerprint(dir: string, manifest: Record<string, unknown>): string | undefined {
  const lines: string[] = [];
  const add = (file: string): void => {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (stat) lines.push(`${file} ${stat.mtimeMs} ${stat.size}`);
  };
  const walk = (folder: string): void => {
    for (const dirent of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, dirent.name);
      if (!dirent.isDirectory()) add(path);
      else if (dirent.name !== 'node_modules') walk(path);
    }
  };
  try {
    const entry = packageEntry(dir, manifest);
    if (!entry) return undefined;
    add(join(dir, 'package.json'));
    const [home, folder] = [realpathSync(dir), realpathSync(dirname(entry))];
    // 入口所在目录经符号链接落到包目录之外的不进去走，只算入口文件：那里可以是任意大的一棵树，这样的包导入时也会被拒
    if (folder === home || folder.startsWith(`${home}${sep}`)) walk(folder);
    else add(entry);
    return lines.sort().join('\n');
  } catch {
    return undefined;
  }
}

/** `root` 下现在认得出的插件包（真实子目录、包清单读得出、带 aalis-plugin 关键词与名字）：名字 → 指纹 */
function scan(root: string): Prints {
  const seen: Prints = new Map();
  let dirents: Dirent[];
  try {
    dirents = readdirSync(root, { withFileTypes: true });
  } catch {
    // 目录没了：里面的都不在了
    return seen;
  }
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    const dir = join(root, dirent.name);
    let manifest: Record<string, unknown>;
    try {
      manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8'));
    } catch {
      // 包清单读不出：不算在
      continue;
    }
    if (declaresPlugin(manifest) && typeof manifest.name === 'string') {
      seen.set(manifest.name, fingerprint(dir, manifest));
    }
  }
  return seen;
}

/**
 * 交回「对一遍」：把 `root`（self/plugins）下现在的插件包与上一遍记下的比，按差别调 `actions`，等这些动作落定。
 * 第一遍与 `known` 比，没给时与调本函数时的样子比。
 *
 * - 包的指纹变了（含新出现的）：登记着的是这一份就 `reload`；这个名字没有登记就 `rescan`（一遍里只调一次）；被别处来的
 *   同名插件占着的不动。
 * - 上一遍有、现在认不出了（文件夹删了、包清单读不出或不再是这个名字）：登记着的是这一份就 `unload`。
 * - 文件夹在但指纹算不出（正在构建）：不动，记着的指纹留到算得出时再比。
 */
export function selfPluginSync(root: string, actions: SelfPluginActions, known = scan(root)): () => Promise<void> {
  return async () => {
    const now = scan(root);
    const work: Promise<unknown>[] = [];
    for (const name of known.keys()) {
      if (!now.has(name) && actions.holds(name)) work.push(actions.unload(name));
    }
    let unregistered = false;
    for (const [name, print] of now) {
      if (print === undefined) now.set(name, known.get(name));
      else if (print !== known.get(name)) {
        const holds = actions.holds(name);
        if (holds) work.push(actions.reload(name));
        else if (holds === undefined) unregistered = true;
      }
    }
    known = now;
    if (unregistered) work.push(actions.rescan());
    await Promise.all(work);
  };
}

/** 文件变动之后等这么久没有新的变动才对一遍：一次构建会连着写好几个文件 */
const SETTLE_MS = 300;

/**
 * 监听 `loader.dir`（self/plugins），变了就对一遍（{@link selfPluginSync}）：新出现的经 `discovery.rescan` 装载，构建产物
 * 变了的经 `discovery.reload` 重新导入，不在了的把这个名字在册的各实例卸下。冷启动装载完之后调用，开始时先对一遍：
 * 与 `loader.baseline` 比，冷启动期间的变动不漏。各遍依次做，一遍没做完时来的变动排在它后面；开始停机之后不再对，监听在
 * 宿主根清理时摘掉
 */
export function watchSelfPlugins(
  app: App,
  discovery: Pick<PluginDiscovery, 'rescan' | 'reload'>,
  loader: Pick<SelfPluginLoader, 'dir' | 'baseline' | 'isSelf'>,
): void {
  const log = app.logger;
  /** 一个动作失败只记下：同一遍里别的动作照常等，这条链上也不留没人接的拒绝 */
  const settled = (what: string, action: Promise<unknown>): Promise<unknown> =>
    action.catch(err => log.error(`${what}失败:`, err));
  const sync = selfPluginSync(
    loader.dir,
    {
      holds(name) {
        const definition = moduleDefinitionOf(app, name);
        return definition && loader.isSelf(definition);
      },
      rescan: () => settled('装载 self/plugins 里新出现的插件', discovery.rescan()),
      reload(name) {
        log.info(`self/plugins 里的插件 "${name}" 变了，重新导入`);
        return settled(`重新导入插件 "${name}" `, discovery.reload(name));
      },
      unload(name) {
        log.info(`self/plugins 里已没有插件 "${name}"，卸下`);
        const instances = app.plugins.getStatus().filter(status => status.name === name);
        return settled(
          `卸下插件 "${name}" `,
          Promise.all(instances.map(status => app.plugins.unload(status.instanceId))),
        );
      },
    },
    loader.baseline,
  );

  let last = Promise.resolve();
  const run = (): void => {
    last = last.then(() => (app.stopping ? undefined : sync()));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watcher = watch(loader.dir, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(run, SETTLE_MS);
  });
  watcher.on('error', err => log.warn('监听 self/plugins 出错:', err));
  app.bind({ lifecycle }).lifecycle.use.onDispose(() => watcher.close());
  run();
}
