import { mkdirSync, realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Logger, PluginDefinition } from '@aalis/core';
import { assertAbsolute } from './data-dir.js';
import { importPluginDefinition } from './node-modules-loader.js';
import type { PluginDescriptor, PluginLoader } from './plugin-discovery.js';
import { discoverPluginPackages } from './providers.js';

// ============================================================
// self-plugins —— 数据目录 self/plugins 下的插件
//
// 这个目录下每个真实的子目录是一个插件包，写在数据目录里、不经安装集：认法与别处相同（包清单带 aalis-plugin 关键词，
// 入口按 import() 的规则解析）。宿主把它接成原加载器之后的第二个来源。
// ============================================================

interface SelfPluginLoader extends PluginLoader {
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
